#!/bin/bash
# Tests install.sh's seeding of machine-local config files.
#
# Runs the real install.sh against a sandbox HOME with every optional step
# disabled, so nothing on this machine is touched: no brew, no launchctl, no
# network, and every symlink lands inside the sandbox.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/install.sh"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }

assert_contains() {
    case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in output" ;; esac
}

SANDBOX="$(mktemp -d)"
trap 'rm -rf "$SANDBOX"' EXIT

run_install() {
    HOME="$SANDBOX" \
    SKILLS_SYNC=0 MACOS_DAEMONS=0 REPY_SETUP=0 DECISIONS_SETUP="${DECISIONS_SETUP:-0}" \
    DECISIONS_TELEGRAM_AGENT="${DECISIONS_TELEGRAM_AGENT:-0}" \
    FRICTIONS_TICK_AGENT="${FRICTIONS_TICK_AGENT:-0}" FRICTION_LIVE_AGENT="${FRICTION_LIVE_AGENT:-0}" SDKMAN_SETUP=0 \
    ARTICLES_PICKS_AGENT="${ARTICLES_PICKS_AGENT:-0}" \
    QBIT_TUNNEL_AGENT="${QBIT_TUNNEL_AGENT:-0}" \
    ECFX_TOOLING=0 ZSH_SETUP=0 KEYBOARD_SETUP=0 TMUX_SETUP=0 PROXY_SETUP=0 WIKI_SYNC_AGENT=0 \
    CLAUDE_COMPONENTS_DIR=/nonexistent \
        bash "$SCRIPT" 2>&1
}

# The files seeded from a committed template, and the mode each must land with.
# sing-box is covered by the sandbox run too, but only when PROXY_SETUP is on;
# it is disabled here because setup_proxy also probes for the sing-box binary.
SEEDED="\
.gitconfig.local:644
.zshrc.local:600
.secrets/secrets.env:600"

echo "install.sh — local config seeding"

echo "first run"
out="$(run_install)"

while IFS=: read -r rel mode; do
    [ -n "$rel" ] || continue
    if [ -f "$SANDBOX/$rel" ]; then
        pass "seeded $rel"
        actual="$(stat -f %Lp "$SANDBOX/$rel")"
        [ "$actual" = "$mode" ] && pass "$rel has mode $mode" \
            || fail "$rel has mode $mode" "got $actual"
    else
        fail "seeded $rel" "file absent"
    fi
done <<< "$SEEDED"

assert_contains "$out" "INERT until filled in" "prints the needs-attention summary"

# --- the seeded copies must not set anything ------------------------------
echo "inertness"
# env -i is REQUIRED, not tidiness. Sourcing in the current environment lets
# ${JIRA_EMAIL:-} fall back to the real value this machine already exports via
# .zshenv, so the test would both pass for the wrong reason on a clean machine
# and PRINT A LIVE API TOKEN into its output on a configured one.
#
# For the same reason the failure message reports only which names were set,
# never their values.
leaked="$(env -i HOME="$SANDBOX" bash -c '
    . "$HOME/.zshrc.local" 2>/dev/null
    for v in CLOUD NOTES_USER NOTES_PORT NOTES_REMOTE_DIR JIRA_EMAIL JIRA_API_TOKEN; do
        eval "x=\${$v:-}"
        [ -n "$x" ] && printf "%s " "$v"
    done')"
[ -z "$leaked" ] \
    && pass "seeded shell configs export nothing" \
    || fail "seeded shell configs export nothing" "these were set: $leaked"

[ "$(readlink "$SANDBOX/.local/bin/m1-backend-test")" = "$TEST_DIR/bin/m1-backend-test" ] \
    && pass "m1-backend-test is on PATH" || fail "m1-backend-test is on PATH" "not linked"

# --- wiki sync ---------------------------------------------------------------
echo "wiki sync"
[ -L "$SANDBOX/.local/bin/wiki-sync" ] && pass "wiki-sync is on PATH" || fail "wiki-sync is on PATH" "not linked"
[ -L "$SANDBOX/.local/bin/decide" ] && [ -L "$SANDBOX/.local/bin/decisions" ] \
    && pass "decide and decisions are on PATH" || fail "decide and decisions are on PATH" "not linked"
[ -L "$SANDBOX/.local/bin/art" ] && pass "art is on PATH" || fail "art is on PATH" "not linked"
[ -e "$SANDBOX/.local/bin/notes" ] && fail "the rsync notes command is gone" "still linked" || pass "the rsync notes command is gone"
[ -e "$SANDBOX/Library/LaunchAgents/local.wiki-sync.plist" ] && fail "WIKI_SYNC_AGENT=0 installs no agent" "plist written" \
    || pass "WIKI_SYNC_AGENT=0 installs no agent"

# --- pi performance report ---------------------------------------------------
echo "pi-perf"
[ "$(readlink "$SANDBOX/.local/bin/pi-perf")" = "$TEST_DIR/bin/pi-perf" ] \
    && pass "pi-perf is linked into ~/.local/bin" \
    || fail "pi-perf is linked into ~/.local/bin" "missing or incorrect link"
[ "$(readlink "$SANDBOX/.local/bin/pi-day-metrics")" = "$TEST_DIR/bin/pi-day-metrics" ] \
    && pass "pi-day-metrics is linked into ~/.local/bin" \
    || fail "pi-day-metrics is linked into ~/.local/bin" "missing or incorrect link"

# --- weekly review metrics ---------------------------------------------------
echo "loop-week"
[ "$(readlink "$SANDBOX/.local/bin/loop-week")" = "$TEST_DIR/bin/loop-week" ] \
    && pass "loop-week is linked into ~/.local/bin" \
    || fail "loop-week is linked into ~/.local/bin" "missing or incorrect link"

# --- sprint backpressure -----------------------------------------------------
echo "backpressure"
[ "$(readlink "$SANDBOX/.local/bin/backpressure")" = "$TEST_DIR/bin/backpressure" ] \
    && pass "backpressure is linked into ~/.local/bin" \
    || fail "backpressure is linked into ~/.local/bin" "missing or incorrect link"

# --- gradle ------------------------------------------------------------------
echo "gradle"
[ "$(readlink "$SANDBOX/.gradle/init.d/groovy-heap.gradle")" = "$TEST_DIR/gradle/init.d/groovy-heap.gradle" ] \
    && pass "groovy-heap.gradle is linked into ~/.gradle/init.d" \
    || fail "groovy-heap.gradle is linked into ~/.gradle/init.d" "$(ls -l "$SANDBOX/.gradle/init.d/groovy-heap.gradle" 2>&1)"

# --- ~/.secrets -------------------------------------------------------------
echo "secrets"
[ "$(stat -f %Lp "$SANDBOX/.secrets")" = "700" ] && pass "~/.secrets has mode 700" \
    || fail "~/.secrets has mode 700" "got $(stat -f %Lp "$SANDBOX/.secrets")"
names="$(SECRETS_FILE="$SANDBOX/.secrets/secrets.env" "$TEST_DIR/bin/secret" -l)"
[ -z "$names" ] && pass "seeded secrets.env sets no name" || fail "seeded secrets.env sets no name" "set: $names"
[ "$(readlink "$SANDBOX/.config/ecfx/jira.env")" = "$SANDBOX/.secrets/secrets.env" ] \
    && pass "ecfx jira.env links to secrets.env" || fail "ecfx jira.env links to secrets.env" "$(ls -l "$SANDBOX/.config/ecfx/jira.env" 2>&1)"
[ -L "$SANDBOX/.local/bin/secret" ] && [ -L "$SANDBOX/.local/bin/secrets" ] \
    && pass "secret and secrets are on PATH" || fail "secret and secrets are on PATH" "not linked"
settings="$SANDBOX/.claude/settings.json"
jq -e --arg g "$TEST_DIR/bin/secrets-guard" \
    '[.hooks.PreToolUse[]? | select(.matcher == "Bash") | .hooks[].command] | index($g) != null' "$settings" >/dev/null \
    && pass "Claude runs secrets-guard before Bash" || fail "Claude runs secrets-guard before Bash" "$(jq -c .hooks.PreToolUse "$settings" 2>&1)"
jq -e --arg g "$TEST_DIR/bin/docker-guard" \
    '[.hooks.PreToolUse[]? | select(.matcher == "Bash") | .hooks[].command] | index($g) != null' "$settings" >/dev/null \
    && pass "Claude runs docker-guard before Bash" || fail "Claude runs docker-guard before Bash" "$(jq -c .hooks.PreToolUse "$settings" 2>&1)"
jq -e --arg g "$TEST_DIR/bin/gitlab-api-guard" \
    '[.hooks.PreToolUse[]? | select(.matcher == "Bash") | .hooks[].command] | index($g) != null' "$settings" >/dev/null \
    && pass "Claude runs gitlab-api-guard before Bash" || fail "Claude runs gitlab-api-guard before Bash" "$(jq -c .hooks.PreToolUse "$settings" 2>&1)"
jq -e --arg g "$TEST_DIR/bin/credentials-guard" \
    '[.hooks.PreToolUse[]? | select(.matcher == "Bash") | .hooks[].command] | index($g) != null' "$settings" >/dev/null \
    && pass "Claude runs credentials-guard before Bash" || fail "Claude runs credentials-guard before Bash" "$(jq -c .hooks.PreToolUse "$settings" 2>&1)"
jq -e --arg c "$TEST_DIR/bin/dashboard-check" \
    '[.hooks.PostToolUse[]? | select(.matcher == "Edit|Write|MultiEdit") | .hooks[].command] | index($c) != null' "$settings" >/dev/null \
    && pass "Claude runs dashboard-check after edits" || fail "Claude runs dashboard-check after edits" "$(jq -c .hooks.PostToolUse "$settings" 2>&1)"
jq -e '.permissions.deny | index("Read(~/.secrets/**)") != null and index("Edit(~/.secrets/**)") != null and index("Read(~/.config/ecfx/jira.env)") != null' "$settings" >/dev/null \
    && pass "Claude file tools are denied ~/.secrets" || fail "Claude file tools are denied ~/.secrets" "$(jq -c .permissions.deny "$settings" 2>&1)"
jq -e --arg p "$TEST_DIR/claude/daily" '.env.CLAUDE_CODE_PLUGIN_DIRS | split(":") | index($p) != null' "$settings" >/dev/null \
    && pass "Claude watches the daily plugin folder" || fail "Claude watches the daily plugin folder" "$(jq -c .env "$settings" 2>&1)"
jq -e '.enabledPlugins["daily@dmitry-dotfiles"] == false' "$settings" >/dev/null \
    && pass "the marketplace copy of daily is off" || fail "the marketplace copy of daily is off" "$(jq -c .enabledPlugins "$settings" 2>&1)"
jq -e '.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE == "50"' "$settings" >/dev/null \
    && pass "Claude auto-compacts at 50%" || fail "Claude auto-compacts at 50%" "$(jq -c .env "$settings" 2>&1)"

# An empty trailing PATH element means "current directory" — a real hazard.
pathv="$( . "$SANDBOX/.zshrc.local" 2>/dev/null; echo "${PATH:-}" )"
case "$pathv" in *:) fail "seeded .zshrc.local leaves no empty PATH element" "PATH ends in ':'" ;;
                 *) pass "seeded .zshrc.local leaves no empty PATH element" ;; esac

# git must not pick up an identity from the seeded file.
if git config -f "$SANDBOX/.gitconfig.local" --get user.name >/dev/null 2>&1; then
    fail "seeded .gitconfig.local sets no user.name" "a name is active"
else
    pass "seeded .gitconfig.local sets no user.name"
fi
# commit.template pointing at a missing path aborts every commit.
if git config -f "$SANDBOX/.gitconfig.local" --get commit.template >/dev/null 2>&1; then
    fail "seeded .gitconfig.local sets no commit.template" "a template is active"
else
    pass "seeded .gitconfig.local sets no commit.template"
fi

# --- a second run must never overwrite real credentials -------------------
echo "idempotence"
echo "export NOTES_USER=real-value" >> "$SANDBOX/.zshrc.local"
jq '.hooks.PreToolUse += [{matcher: "Bash", hooks: [{type: "command", command: "/other/pre-hook"}]}]
    | .hooks.PostToolUse += [{matcher: "Write", hooks: [{type: "command", command: "/other/post-hook"}]}]
    | .env.CLAUDE_CODE_PLUGIN_DIRS = "/other/plugin:~/elsewhere/claude/daily/:/x/worktrees/dotfiles/w/claude/daily:\(.env.CLAUDE_CODE_PLUGIN_DIRS)"
    | .env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "70"' \
    "$SANDBOX/.claude/settings.json" > "$SANDBOX/s.json" && mv "$SANDBOX/s.json" "$SANDBOX/.claude/settings.json"
before="$(shasum -a 256 < "$SANDBOX/.zshrc.local")"
out2="$(run_install)"
[ "$(readlink "$SANDBOX/.local/bin/pi-perf")" = "$TEST_DIR/bin/pi-perf" ] \
    && pass "re-run keeps the pi-perf link" \
    || fail "re-run keeps the pi-perf link" "missing or incorrect link"
[ "$(readlink "$SANDBOX/.local/bin/pi-day-metrics")" = "$TEST_DIR/bin/pi-day-metrics" ] \
    && pass "re-run keeps the pi-day-metrics link" \
    || fail "re-run keeps the pi-day-metrics link" "missing or incorrect link"
[ "$(readlink "$SANDBOX/.local/bin/loop-week")" = "$TEST_DIR/bin/loop-week" ] \
    && pass "re-run keeps the loop-week link" \
    || fail "re-run keeps the loop-week link" "missing or incorrect link"
[ "$(readlink "$SANDBOX/.local/bin/backpressure")" = "$TEST_DIR/bin/backpressure" ] \
    && pass "re-run keeps the backpressure link" \
    || fail "re-run keeps the backpressure link" "missing or incorrect link"
after="$(shasum -a 256 < "$SANDBOX/.zshrc.local")"
[ "$before" = "$after" ] && pass "re-run leaves an existing file untouched" \
    || fail "re-run leaves an existing file untouched" "checksum changed"
case "$out2" in *"INERT until filled in"*) fail "re-run seeds nothing new" "summary printed again" ;;
                *) pass "re-run seeds nothing new" ;; esac
n="$(jq --arg g "$TEST_DIR/bin/secrets-guard" '[.hooks.PreToolUse[]?.hooks[]? | select(.command == $g)] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds the guard hook once" || fail "re-run adds the guard hook once" "found $n"
n="$(jq --arg g "$TEST_DIR/bin/docker-guard" '[.hooks.PreToolUse[]?.hooks[]? | select(.command == $g)] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds the docker hook once" || fail "re-run adds the docker hook once" "found $n"
n="$(jq --arg g "$TEST_DIR/bin/gitlab-api-guard" '[.hooks.PreToolUse[]?.hooks[]? | select(.command == $g)] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds the gitlab-api hook once" || fail "re-run adds the gitlab-api hook once" "found $n"
n="$(jq --arg g "$TEST_DIR/bin/credentials-guard" '[.hooks.PreToolUse[]?.hooks[]? | select(.command == $g)] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds the credentials hook once" || fail "re-run adds the credentials hook once" "found $n"
n="$(jq --arg c "$TEST_DIR/bin/dashboard-check" '[.hooks.PostToolUse[]?.hooks[]? | select(.command == $c)] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds the dashboard-check hook once" || fail "re-run adds the dashboard-check hook once" "found $n"
n="$(jq --arg s "$TEST_DIR/bin/session-save hook" '[.hooks.SessionEnd[]?.hooks[]? | select(.command == $s)] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds the session-save SessionEnd hook once" || fail "re-run adds the session-save SessionEnd hook once" "found $n"
[ -L "$SANDBOX/.local/bin/session-save" ] && pass "session-save is linked into ~/.local/bin" \
    || fail "session-save is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/session-save" 2>&1)"
n="$(jq '[.hooks.PreToolUse[]?.hooks[]?, .hooks.PostToolUse[]?.hooks[]? | select(.command | startswith("/other/"))] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "2" ] && pass "re-run keeps other tools' hooks" || fail "re-run keeps other tools' hooks" "found $n"
n="$(jq '[.permissions.deny[] | select(. == "Read(~/.secrets/**)")] | length' "$SANDBOX/.claude/settings.json")"
[ "$n" = "1" ] && pass "re-run adds each deny rule once" || fail "re-run adds each deny rule once" "found $n"
dirs="$(jq -r '.env.CLAUDE_CODE_PLUGIN_DIRS' "$SANDBOX/.claude/settings.json")"
[ "$dirs" = "/other/plugin:$TEST_DIR/claude/daily" ] && pass "re-run keeps other plugin folders and lists daily once" \
    || fail "re-run keeps other plugin folders and lists daily once" "got $dirs"
pct="$(jq -r '.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE' "$SANDBOX/.claude/settings.json")"
[ "$pct" = "70" ] && pass "re-run keeps a hand-set auto-compact threshold" \
    || fail "re-run keeps a hand-set auto-compact threshold" "got $pct"

# --- a missing template must warn, not crash ------------------------------
echo "missing template"
out3="$(HOME="$SANDBOX" bash -c '
    log_warn() { echo "[WARN] $1"; }
    log_info() { echo "[INFO] $1"; }
    SEEDED_CONFIGS=()
    '"$(sed -n '/^seed_local_config()/,/^}/p' "$SCRIPT")"'
    seed_local_config /nonexistent/template.example "$HOME/should-not-exist" 600 hint
    echo "survived rc=$?"
')"
assert_contains "$out3" "Missing template" "warns on a missing template"
assert_contains "$out3" "survived rc=0" "does not abort the install"
[ -e "$SANDBOX/should-not-exist" ] && fail "creates nothing when template missing" "file created" \
    || pass "creates nothing when template missing"

# --- global commands must stay out of the context window ------------------
echo "claude commands"
for cmd in "$TEST_DIR"/claude/commands/*.md; do
    [ -e "$cmd" ] || continue
    name="$(basename "$cmd")"
    if sed -n '1,/^---$/{/^---$/!p;}' <(tail -n +2 "$cmd") | grep -qx 'disable-model-invocation: true'; then
        pass "$name is invoke-only"
    else
        fail "$name is invoke-only" "missing disable-model-invocation: true in frontmatter"
    fi
    [ -L "$SANDBOX/.claude/commands/$name" ] && pass "$name linked into ~/.claude/commands" \
        || fail "$name linked into ~/.claude/commands" "no symlink in sandbox"
done

# --- decisions app ------------------------------------------------------------
echo "decisions app"
STUB="$SANDBOX/stub-bin"; mkdir -p "$STUB"
cat > "$STUB/cargo" <<'EOF'
#!/bin/bash
echo "$*" >> "$HOME/cargo.log"
root=""; while [ $# -gt 0 ]; do [ "$1" = --root ] && root="$2"; shift; done
mkdir -p "$root/bin" && printf '#!/bin/sh\n' > "$root/bin/decisions" && chmod +x "$root/bin/decisions"
EOF
chmod +x "$STUB/cargo"
FIXTURE="$SANDBOX/decisions-src"; mkdir -p "$FIXTURE/src"
printf '[package]\nname = "decisions"\n' > "$FIXTURE/Cargo.toml"; printf 'fn main() {}\n' > "$FIXTURE/src/main.rs"; : > "$FIXTURE/Cargo.lock"
run_decisions() { PATH="$STUB:$PATH" DECISIONS_SETUP=1 DECISIONS_SRC="$FIXTURE" run_install; }
run_decisions >/dev/null
[ -x "$SANDBOX/.local/share/decisions/bin/decisions" ] && pass "builds the decisions app" || fail "builds the decisions app" "$(cat "$SANDBOX/cargo.log" 2>&1)"
assert_contains "$(cat "$SANDBOX/cargo.log")" "install --locked --quiet --path $FIXTURE --root $SANDBOX/.local/share/decisions" "with cargo install --locked into ~/.local/share/decisions"
run_decisions >/dev/null
[ "$(wc -l < "$SANDBOX/cargo.log" | tr -d ' ')" = 1 ] && pass "skips the build when the sources did not change" || fail "skips the build when the sources did not change" "$(cat "$SANDBOX/cargo.log")"
[ "$(readlink "$SANDBOX/.local/bin/run-day-inbox-answer")" = "$TEST_DIR/bin/run-day-inbox-answer" ] && pass "the run-day inbox hook is linked" || fail "the run-day inbox hook is linked" "$(ls -l "$SANDBOX/.local/bin/run-day-inbox-answer" 2>&1)"
out="$(PATH="$STUB:$PATH" DECISIONS_SETUP=1 DECISIONS_SRC="$SANDBOX/nowhere" run_install)"
assert_contains "$out" "clone https://github.com/whitel1ght/decisions" "a missing source says where to get it"

# --- decisions Telegram agent ---------------------------------------------------
echo "decisions telegram agent"
cat > "$STUB/launchctl" <<'EOF'
#!/bin/bash
echo "$*" >> "$HOME/launchctl.log"
EOF
chmod +x "$STUB/launchctl"
AGENT="$SANDBOX/Library/LaunchAgents/local.decisions-telegram.plist"
run_tg() { PATH="$STUB:$PATH" DECISIONS_TELEGRAM_AGENT=1 run_install; }
out="$(run_tg)"
[ -e "$AGENT" ] && fail "no agent before pairing" "plist written" || pass "no agent before pairing"
assert_contains "$out" "decisions telegram pair" "says to pair first"
mkdir -p "$SANDBOX/.local/state/run-day/decisions"
printf '{\n  "chat_id": 42,\n  "enabled": true\n}\n' > "$SANDBOX/.local/state/run-day/decisions/telegram.json"
run_tg >/dev/null
[ -e "$AGENT" ] && pass "installs the agent once paired" || fail "installs the agent once paired" "no plist"
assert_contains "$(cat "$AGENT" 2>/dev/null)" "<string>$SANDBOX/.local/bin/decisions</string>" "the agent runs the decisions wrapper"
assert_contains "$(cat "$AGENT" 2>/dev/null)" "<string>run</string>" "with telegram run"
assert_contains "$(cat "$SANDBOX/launchctl.log" 2>/dev/null)" "bootstrap gui/" "and loads it"
n=$(grep -c bootstrap "$SANDBOX/launchctl.log" 2>/dev/null)
run_tg >/dev/null
[ "$(grep -c bootstrap "$SANDBOX/launchctl.log" 2>/dev/null)" = "$n" ] && pass "an unchanged agent is not reloaded" || fail "an unchanged agent is not reloaded" "$(cat "$SANDBOX/launchctl.log")"
echo '// changed' >> "$FIXTURE/src/main.rs"
DECISIONS_SETUP=1 DECISIONS_SRC="$FIXTURE" run_tg >/dev/null
assert_contains "$(cat "$SANDBOX/launchctl.log" 2>/dev/null)" "kickstart -k gui/" "a rebuilt binary restarts the bot"

# --- frictions tick agent ---------------------------------------------------------
echo "frictions tick agent"
FAGENT="$SANDBOX/Library/LaunchAgents/local.frictions-tick.plist"
run_ft() { PATH="$STUB:$PATH" FRICTIONS_TICK_AGENT=1 run_install; }
run_ft >/dev/null
for f in frictions friction-cards; do
    [ "$(readlink "$SANDBOX/.local/bin/$f")" = "$TEST_DIR/bin/$f" ] && pass "$f is linked into ~/.local/bin" \
        || fail "$f is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/$f" 2>&1)"
done
ftxt="$(cat "$FAGENT" 2>/dev/null)"
assert_contains "$ftxt" "<string>local.frictions-tick</string>" "the tick agent has its label"
assert_contains "$ftxt" "<key>StartInterval</key>
  <integer>120</integer>" "the tick agent runs every 120 seconds"
assert_contains "$ftxt" "<string>$SANDBOX/.local/bin/friction-cards</string>" "the tick agent runs friction-cards"
assert_contains "$ftxt" "<string>tick</string>" "with tick"
assert_contains "$ftxt" "<string>$SANDBOX/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>" "with the PATH that finds the links"
assert_contains "$ftxt" "$SANDBOX/Library/Logs/frictions-tick.log" "and logs to ~/Library/Logs"
assert_contains "$(cat "$SANDBOX/launchctl.log" 2>/dev/null)" "bootstrap gui/$(id -u) $FAGENT" "and loads it"
n=$(grep -c "bootstrap.*frictions-tick" "$SANDBOX/launchctl.log" 2>/dev/null)
sum_before="$(cd "$SANDBOX" && ls -l .local/bin/frictions .local/bin/friction-cards | shasum; shasum "$FAGENT")"
run_ft >/dev/null
sum_after="$(cd "$SANDBOX" && ls -l .local/bin/frictions .local/bin/friction-cards | shasum; shasum "$FAGENT")"
[ "$sum_before" = "$sum_after" ] && pass "re-running install leaves the links and the plist unchanged" || fail "re-running install leaves the links and the plist unchanged" "$sum_before / $sum_after"
[ "$(grep -c "bootstrap.*frictions-tick" "$SANDBOX/launchctl.log" 2>/dev/null)" = "$n" ] && pass "an unchanged tick agent is not reloaded" || fail "an unchanged tick agent is not reloaded" "$(cat "$SANDBOX/launchctl.log")"

# --- live friction agent ----------------------------------------------------------
echo "friction live agent"
LAGENT="$SANDBOX/Library/LaunchAgents/local.friction-live.plist"
[ ! -e "$LAGENT" ] && pass "opt-out writes no live agent" || fail "opt-out" "plist exists"
mkdir -p "$SANDBOX/live-source/bin" "$SANDBOX/live-source/launchd"
cp "$TEST_DIR/launchd/friction-live.plist" "$SANDBOX/live-source/launchd/friction-live.plist" 2>/dev/null || :
printf '#!/bin/bash\necho init >> "$HOME/live-init.log"\n' > "$SANDBOX/live-source/bin/friction-live"
chmod +x "$SANDBOX/live-source/bin/friction-live"
run_live() {
  HOME="$SANDBOX" DOTFILES_DIR="$SANDBOX/live-source" bash -c '
    log_info() { :; }; log_warn() { echo "$*" >&2; }
    launchctl() {
      echo "$*" >> "$HOME/live-launchctl.log"
      case "$1" in
        print) [ -e "$HOME/live-loaded" ] ;;
        bootout) rm -f "$HOME/live-loaded" ;;
        bootstrap) [ ! -e "$HOME/live-bootstrap-fail" ] || return 1; touch "$HOME/live-loaded" ;;
        *) return 1 ;;
      esac
    }
    '"$(sed -n '/^setup_friction_live()/,/^}/p' "$SCRIPT")"'
    setup_friction_live
  '
}
# A failed initialisation must not register the agent.
printf '#!/bin/bash\nexit 1\n' > "$SANDBOX/live-source/bin/friction-live"
run_live && fail "failed init prevents bootstrap" "setup succeeded" || pass "failed init prevents bootstrap"
[ ! -e "$LAGENT" ] && pass "failed init writes no agent" || fail "failed init writes no agent" "plist exists"
printf '#!/bin/bash\necho init >> "$HOME/live-init.log"\n' > "$SANDBOX/live-source/bin/friction-live"
run_live
[ -e "$SANDBOX/live-init.log" ] && pass "initializes before registration" || fail "initializes before registration" "init not run"
[ -e "$LAGENT" ] && pass "live agent installed" || fail "live agent installed" "missing"
python3 - "$LAGENT" "$SANDBOX" <<'PYTEST' && pass "valid live plist and schedule" || fail "valid live plist and schedule" "invalid"
import plistlib,sys
with open(sys.argv[1], 'rb') as f: p=plistlib.load(f)
assert p['Label']=='local.friction-live' and p['StartInterval']==1800
assert p['ProgramArguments']==[sys.argv[2]+'/.local/bin/friction-live','tick']
assert p['EnvironmentVariables']['PATH'].startswith(sys.argv[2]+'/.local/bin:')
PYTEST
assert_contains "$(cat "$SANDBOX/live-launchctl.log" 2>/dev/null)" "bootstrap gui/$(id -u) $LAGENT" "live agent bootstrapped"
n=$(grep -c 'bootstrap.*friction-live' "$SANDBOX/live-launchctl.log" 2>/dev/null)
run_live
[ "$(grep -c 'bootstrap.*friction-live' "$SANDBOX/live-launchctl.log" 2>/dev/null)" = "$n" ] && pass "unchanged loaded live agent not reloaded" || fail "unchanged loaded live agent" "reloaded"
rm -f "$SANDBOX/live-loaded"
touch "$SANDBOX/live-bootstrap-fail"
out=$(run_live 2>&1); status=$?
[ "$status" -ne 0 ] && pass "failed retry reports failure" || fail "failed retry reports failure" "$out"
assert_contains "$out" "Could not load $LAGENT" "failed retry warns"
[ "$(grep -c 'bootstrap.*friction-live' "$SANDBOX/live-launchctl.log" 2>/dev/null)" -eq "$((n + 1))" ] && pass "unloaded live agent retries bootstrap" || fail "unloaded live agent retries bootstrap" "no retry"
rm -f "$SANDBOX/live-bootstrap-fail"
run_live
[ -e "$SANDBOX/live-loaded" ] && pass "subsequent retry registers unchanged agent" || fail "subsequent retry registers unchanged agent" "not loaded"
[ "$(grep -c 'bootstrap.*friction-live' "$SANDBOX/live-launchctl.log" 2>/dev/null)" -eq "$((n + 2))" ] && pass "successful retry bootstraps once" || fail "successful retry bootstraps once" "unexpected bootstrap count"

# --- articles picks agent ---------------------------------------------------------
echo "articles picks agent"
PAGENT="$SANDBOX/Library/LaunchAgents/local.articles-picks.plist"
run_ap() { PATH="$STUB:$PATH" ARTICLES_PICKS_AGENT=1 run_install; }
run_ap >/dev/null
[ "$(readlink "$SANDBOX/.local/bin/articles-picks-daily")" = "$TEST_DIR/bin/articles-picks-daily" ] \
    && pass "articles-picks-daily is linked into ~/.local/bin" \
    || fail "articles-picks-daily is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/articles-picks-daily" 2>&1)"
ptxt="$(cat "$PAGENT" 2>/dev/null)"
assert_contains "$ptxt" "<string>local.articles-picks</string>" "the picks agent has its label"
assert_contains "$ptxt" "<key>Hour</key>
    <integer>8</integer>
    <key>Minute</key>
    <integer>30</integer>" "the picks agent runs at 08:30"
assert_contains "$ptxt" "<string>$SANDBOX/.local/bin/articles-picks-daily</string>" "the picks agent runs articles-picks-daily"
assert_contains "$ptxt" "$SANDBOX/Library/Logs/articles-picks.log" "and logs to ~/Library/Logs"
assert_contains "$(cat "$SANDBOX/launchctl.log" 2>/dev/null)" "bootstrap gui/$(id -u) $PAGENT" "and loads it"
n=$(grep -c "bootstrap.*articles-picks" "$SANDBOX/launchctl.log" 2>/dev/null)
run_ap >/dev/null
[ "$(grep -c "bootstrap.*articles-picks" "$SANDBOX/launchctl.log" 2>/dev/null)" = "$n" ] && pass "an unchanged picks agent is not reloaded" || fail "an unchanged picks agent is not reloaded" "$(cat "$SANDBOX/launchctl.log")"

# --- qbit tunnel agent ------------------------------------------------------------
echo "qbit tunnel agent"
QAGENT="$SANDBOX/Library/LaunchAgents/local.qbit-tunnel.plist"
run_qt() { PATH="$STUB:$PATH" QBIT_TUNNEL_AGENT=1 run_install; }
run_qt >/dev/null
[ "$(readlink "$SANDBOX/.local/bin/qbit-tunnel")" = "$TEST_DIR/bin/qbit-tunnel" ] \
    && pass "qbit-tunnel is linked into ~/.local/bin" \
    || fail "qbit-tunnel is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/qbit-tunnel" 2>&1)"
qtxt="$(cat "$QAGENT" 2>/dev/null)"
assert_contains "$qtxt" "<string>local.qbit-tunnel</string>" "the tunnel agent has its label"
assert_contains "$qtxt" "<string>$SANDBOX/.local/bin/qbit-tunnel</string>" "the tunnel agent runs qbit-tunnel"
assert_contains "$qtxt" "$SANDBOX/Library/Logs/qbit-tunnel.log" "and logs to ~/Library/Logs"
assert_contains "$(cat "$SANDBOX/launchctl.log" 2>/dev/null)" "bootstrap gui/$(id -u) $QAGENT" "and loads it"
n=$(grep -c "bootstrap.*qbit-tunnel" "$SANDBOX/launchctl.log" 2>/dev/null)
run_qt >/dev/null
[ "$(grep -c "bootstrap.*qbit-tunnel" "$SANDBOX/launchctl.log" 2>/dev/null)" = "$n" ] && pass "an unchanged tunnel agent is not reloaded" || fail "an unchanged tunnel agent is not reloaded" "$(cat "$SANDBOX/launchctl.log")"

# --- the sibling system repos get the same commit hook --------------------
echo "commit hooks for the decisions and articles repos"
git init -q "$SANDBOX/projects/decisions"
git init -q "$SANDBOX/projects/articles"
out="$(run_install)"
for r in decisions articles; do
    got="$(git -C "$SANDBOX/projects/$r" config core.hooksPath)"
    [ "$got" = "$TEST_DIR/.githooks" ] && pass "$r hooksPath is the dotfiles hook folder" \
        || fail "$r hooksPath is the dotfiles hook folder" "got [$got]"
done
rm -rf "$SANDBOX/projects/articles"
out="$(run_install)"
[ ! -e "$SANDBOX/projects/articles" ] && pass "a missing repo is skipped, not created" || fail "a missing repo is skipped, not created" "created"

echo "words"
run_install >/dev/null
[ "$(readlink "$SANDBOX/.local/bin/words")" = "$TEST_DIR/bin/words" ] && pass "words is linked into ~/.local/bin" \
    || fail "words is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/words" 2>&1)"
[ "$(readlink "$SANDBOX/.local/bin/drills")" = "$TEST_DIR/bin/drills" ] && pass "drills is linked into ~/.local/bin" \
    || fail "drills is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/drills" 2>&1)"
[ "$(readlink "$SANDBOX/.local/bin/img-preview")" = "$TEST_DIR/bin/img-preview" ] && pass "img-preview is linked into ~/.local/bin" \
    || fail "img-preview is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/img-preview" 2>&1)"

echo "mr-ship"
run_install >/dev/null
[ "$(readlink "$SANDBOX/.local/bin/mr-ship")" = "$TEST_DIR/bin/mr-ship" ] && pass "mr-ship is linked into ~/.local/bin" \
    || fail "mr-ship is linked into ~/.local/bin" "$(ls -l "$SANDBOX/.local/bin/mr-ship" 2>&1)"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

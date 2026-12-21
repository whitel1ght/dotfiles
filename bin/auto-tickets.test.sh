#!/bin/bash
# Offline tests for bin/auto-tickets. ssh, scp, nc, tmux, glab, pi, jira-api, ticket-move,
# wt, notify-telegram and curl are stubs; nothing reaches a real machine or service.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CMD="$TEST_DIR/auto-tickets"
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

echo "auto-tickets (Mac half)"
cat > "$STUBS/ssh" <<'EOF'
#!/bin/bash
args=("$@"); n=${#args[@]}
host="${args[n-2]}"; cmd="${args[n-1]}"
if [ -n "${SSH_LOG:-}" ]; then printf '%s|%s\n' "$host" "$cmd" >> "$SSH_LOG"; fi
[ ! -e "${SSH_DOWN:-/nonexistent}" ] || exit 255
case "$cmd" in
  *start-remote*) echo "started run 20261216T000001Z (stub)" ;;
  *status-remote*) echo "run: 20261216T000001Z  status: running  phase: tickets" ;;
  *stop-remote*) echo "stop requested for 20261216T000001Z (stub)" ;;
  *report-remote*) printf '# Auto-tickets run 20261216T000001Z\n\nbody line\n' ;;
  *events-remote*)
    if [ -n "${EVENTS_DONE_MARKER:-}" ] && [ ! -e "$EVENTS_DONE_MARKER" ]; then
      printf '#STATE running tickets \n{"time":"t","text":"hello from m1"}\n'
      : > "$EVENTS_DONE_MARKER"
    else
      printf '#STATE done done 2026-12-16T00:01:00Z\n'
    fi ;;
  *) ;;
esac
EOF
cat > "$STUBS/scp" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "${SCP_LOG:-/dev/null}"
EOF
stub nc '[ -e "$LAN_UP" ]'
stub curl 'exit 0'
chmod +x "$STUBS/ssh" "$STUBS/scp"

mkdir -p "$SANDBOX/run-day/decisions"
printf '{"chat_id": 777}\n' > "$SANDBOX/run-day/decisions/telegram.json"
MACSTATE="$SANDBOX/mac-state"
mac() { ( PATH="$STUBS:$PATH" HOME="$SANDBOX/home" RUN_DAY_STATE_DIR="$SANDBOX/run-day" \
  AUTO_TICKETS_STATE="$MACSTATE" SSH_LOG="$SANDBOX/ssh.log" SCP_LOG="$SANDBOX/scp.log" \
  LAN_UP="$SANDBOX/lan-up" SSH_DOWN="$SANDBOX/ssh-down" AUTO_TICKETS_NO_WATCH=1 \
  AUTO_TICKETS_NOTIFY="$STUBS/notify-telegram" "$CMD" "$@" ) 2>&1; }

out=$(mac start --limit 2 --days 30 --scope sprint --model opencode-go/deepseek-v4.1-flash); rc=$?
assert_eq 0 "$rc" "start succeeds with stubs"
assert_contains "$out" "started run 20261216T000001Z" "start prints the remote start line"
assert_contains "$(cat "$SANDBOX/ssh.log")" "m1-away|" "off the LAN it goes through m1-away"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "start-remote --limit 2 --days 30 --scope sprint --model opencode-go/deepseek-v4.1-flash --chat-id 777" "passes options and the decisions chat id"
assert_contains "$(cat "$SANDBOX/scp.log")" "auto-tickets" "copies auto-tickets"
assert_contains "$(cat "$SANDBOX/scp.log")" "m1-away:.local/state/auto-tickets/auto-tickets.sh.new" "to the remote state path"

touch "$SANDBOX/lan-up"; : > "$SANDBOX/ssh.log"
out=$(mac start --chat-id -100123 --limit 1); rc=$?
assert_eq 0 "$rc" "start works on the LAN with an explicit chat id"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "m1|" "on the LAN it uses m1"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "--chat-id -100123" "passes a negative chat id"

out=$(mac start --scope nope); rc=$?
assert_eq 2 "$rc" "bad scope is rejected locally"
out=$(mac start --limit 0); rc=$?
assert_eq 2 "$rc" "bad limit is rejected locally"

touch "$SANDBOX/ssh-down"
out=$(mac start); rc=$?
assert_eq 1 "$rc" "unreachable M1 exits 1"
assert_contains "$out" "not reachable over" "and says so"
rm -f "$SANDBOX/ssh-down"

out=$(mac status)
assert_contains "$out" "status: running" "status calls the remote status"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "status-remote" "with status-remote"
out=$(mac stop)
assert_contains "$out" "stop requested" "stop calls the remote stop"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "stop-remote" "with stop-remote"
out=$(mac report)
assert_contains "$out" "body line" "report prints the remote report"
assert_eq "# Auto-tickets run 20261216T000001Z

body line" "$(cat "$MACSTATE/reports/20261216T000001Z.md")" "report saves a local copy"

# Local watcher polls events-remote and sends queued messages through local notify-telegram.
cat > "$STUBS/notify-telegram" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "$WATCH_NOTIFY_LOG"
cat >> "$WATCH_NOTIFY_LOG"
printf -- '---\n' >> "$WATCH_NOTIFY_LOG"
EOF
chmod +x "$STUBS/notify-telegram"
: > "$SANDBOX/watch-notify.log"
( PATH="$STUBS:$PATH" HOME="$SANDBOX/home" RUN_DAY_STATE_DIR="$SANDBOX/run-day" SSH_LOG="$SANDBOX/watch-ssh.log" \
  AUTO_TICKETS_STATE="$MACSTATE" AUTO_TICKETS_NOTIFY="$STUBS/notify-telegram" AUTO_TICKETS_WATCH_POLL=0.05 \
  EVENTS_DONE_MARKER="$SANDBOX/events-done" WATCH_NOTIFY_LOG="$SANDBOX/watch-notify.log" \
  "$CMD" watch-remote m1 20261216T000001Z 777 ) >/dev/null 2>&1; rc=$?
assert_eq 0 "$rc" "watch-remote exits when the run is done"
assert_contains "$(cat "$SANDBOX/watch-notify.log")" "--chat-id 777" "watcher passes the chat id to notify-telegram"
assert_contains "$(cat "$SANDBOX/watch-notify.log")" "hello from m1" "watcher sends the queued message"
assert_contains "$(cat "$SANDBOX/watch-ssh.log")" "events-remote 20261216T000001Z" "watcher polls events-remote"

echo "auto-tickets (M1 half)"
H="$SANDBOX/m1-home"
mkdir -p "$H/.local/state/auto-tickets" "$H/.pi/agent/skills/find-auto-tickets" \
  "$H/.pi/agent/prompts" "$H/projects/ecfx-backend/.git" \
  "$H/projects/ecfx-dashboard/.git" "$H/wiki" "$SANDBOX/jira"
: > "$H/.pi/agent/skills/find-auto-tickets/SKILL.md"
: > "$H/.pi/agent/prompts/review-local.md"
STATE="$H/.local/state/auto-tickets"
WORKTREES="$H/projects/worktrees"
mkdir -p "$WORKTREES"

# Fake pi: auth/list for preflight; discovery writes the queue from FAKE_QUEUE;
# tickets emit a DONE or BLOCKED marker based on the key in the prompt.
cat > "$STUBS/pi" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "$PI_LOG"
if [ "$1" = "auth" ]; then echo ready; exit 0; fi
if [ "$1" = "--list-models" ]; then echo "opencode-go  deepseek-v4.1-flash  1M  384K  yes  yes"; exit 0; fi
tmpl=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--prompt-template" ]; then tmpl="$a"; fi
  prev="$a"
done
dir="$(dirname "$tmpl")"
if [ "$(basename "$tmpl")" = "auto-tickets-discover.md" ]; then
  if [ -n "${FAKE_QUEUE:-}" ]; then q="$FAKE_QUEUE"; else q='{"tickets":[]}'; fi
  printf '%s\n' "$q" > "$dir/queue.json"
  echo "DISCOVERY DONE"
  exit 0
fi
case "$*" in
  *"/auto-tickets-ship ECFX-1 "*) echo "AUTO-TICKET DONE: https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/11" ;;
  *"/auto-tickets-ship ECFX-2 "*) echo "AUTO-TICKET BLOCKED: needs a product decision" ;;
  *) echo "AUTO-TICKET DONE: https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/99" ;;
esac
EOF
chmod +x "$STUBS/pi"

cat > "$STUBS/jira-api" <<'EOF'
#!/bin/bash
FILE_DIR="$JIRA_FAKE"
mkdir -p "$FILE_DIR"
printf '%s\n' "$*" >> "$JIRA_LOG"
if [ "$1" = "GET" ] && [ "$2" = "myself" ]; then
  echo '{"accountId":"me-1","displayName":"Me"}'; exit 0
fi
if [ "$1" = "GET" ] && [[ "$2" == issue/* ]]; then
  rest="${2#issue/}"; key="${rest%%\?*}"; q="${rest#*\?}"
  status="$(cat "$FILE_DIR/$key.status" 2>/dev/null || echo 'To-Do')"
  acct="$(cat "$FILE_DIR/$key.account" 2>/dev/null || true)"
  name="$(cat "$FILE_DIR/$key.assignee" 2>/dev/null || echo 'Other Person')"
  if [[ "$q" == *"status,assignee,summary"* ]]; then
    if [ -n "$acct" ]; then a="{\"accountId\":\"$acct\",\"displayName\":\"$name\"}"; else a=null; fi
    printf '{"fields":{"status":{"name":"%s"},"assignee":%s,"summary":"stub"}}\n' "$status" "$a"; exit 0
  fi
  if [[ "$q" == *"fields=assignee"* ]]; then
    if [ -n "$acct" ]; then printf '{"fields":{"assignee":{"accountId":"%s"}}}\n' "$acct"; else echo '{"fields":{"assignee":null}}'; fi; exit 0
  fi
  if [[ "$q" == *"fields=status"* ]]; then
    printf '{"fields":{"status":{"name":"%s"}}}\n' "$status"; exit 0
  fi
fi
if [ "$1" = "PUT" ] && [[ "$2" == issue/*/assignee ]]; then
  key="${2#issue/}"; key="${key%/assignee}"
  acct="$(printf '%s' "$3" | jq -r '.accountId // ""')"
  printf '%s' "$acct" > "$FILE_DIR/$key.account"
  exit 0
fi
exit 1
EOF
cat > "$STUBS/ticket-move" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "$TICKET_MOVE_LOG"
printf 'In Progress' > "$JIRA_FAKE/$1.status"
EOF
cat > "$STUBS/glab" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "$GLAB_LOG"
case "$*" in
  "api user") echo '{"username":"me"}'; exit 0 ;;
  *merge_requests*) echo "${FAKE_MRS:-[]}"; exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat > "$STUBS/wt" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "$WT_LOG"
if [ "${FAKE_WT_FAIL:-}" = "$3" ]; then echo "wt: branch already exists" >&2; exit 1; fi
if [ "${FAKE_WT_SKIP:-}" = "$3" ]; then echo ''; exit 0; fi
dest="$WORKTREES/$2/$3"
mkdir -p "$dest"
echo "$dest"
EOF
cat > "$STUBS/notify-telegram" <<'EOF'
#!/bin/bash
cat >> "$NOTIFY_LOG"
printf -- '---\n' >> "$NOTIFY_LOG"
EOF
stub docker 'exit 0'
chmod +x "$STUBS/jira-api" "$STUBS/ticket-move" "$STUBS/glab" "$STUBS/wt" "$STUBS/notify-telegram"

m1() { ( PATH="$STUBS:$PATH" HOME="$H" AUTO_TICKETS_STATE="$STATE" \
  AUTO_TICKETS_DOTFILES="$H/projects/dotfiles" PROJECTS_DIR="$H/projects" \
  AUTO_TICKETS_WORKTREES="$WORKTREES" WORKTREES="$WORKTREES" WIKI_DIR="$H/wiki" AUTO_TICKETS_NOTIFY="$STUBS/notify-telegram" \
  AUTO_TICKETS_PI_BIN="$STUBS/pi" AUTO_TICKETS_NO_PULL=1 AUTO_TICKETS_NO_PLINK=1 AUTO_TICKETS_NO_REPOS_SYNC=1 \
  AUTO_TICKETS_POLL=0.05 AUTO_TICKET_TIMEOUT=5 AUTO_DISCOVERY_TIMEOUT=5 \
  PI_LOG="$SANDBOX/pi.log" JIRA_LOG="$SANDBOX/jira.log" JIRA_FAKE="$SANDBOX/jira" \
  TICKET_MOVE_LOG="$SANDBOX/ticket-move.log" GLAB_LOG="$SANDBOX/glab.log" WT_LOG="$SANDBOX/wt.log" \
  NOTIFY_LOG="$SANDBOX/notify.log" TMUX_UP="$SANDBOX/tmux-up" TMUX_LOG="$SANDBOX/tmux.log" "$CMD" "$@" ) 2>&1; }

stub tmux 'case "$1" in
  has-session) [ -e "$TMUX_UP" ] ;;
  new-session) : > "$TMUX_UP"; printf "%s\n" "$*" >> "$TMUX_LOG" ;;
  *) printf "%s\n" "$*" >> "$TMUX_LOG" ;;
esac'
: > "$SANDBOX/tmux.log"
out=$(m1 start-remote --limit 4 --days 45 --scope backlog --model opencode-go/deepseek-v4.1-flash --chat-id 555); rc=$?
assert_eq 0 "$rc" "start-remote succeeds"
runid="$(bash -c 'sed -n "s/^started run \([^ ]*\).*/\1/p" <<< "$1"' _ "$out")"
[ -n "$runid" ] && pass "start-remote prints a run id" || fail "start-remote prints a run id" "$out"
assert_eq "$runid" "$(cat "$STATE/latest")" "start-remote records latest"
assert_eq "4" "$(jq -r .limit "$STATE/runs/$runid/config.json")" "config stores limit"
assert_eq "555" "$(jq -r .chat_id "$STATE/runs/$runid/config.json")" "config stores chat id"
assert_contains "$(cat "$SANDBOX/tmux.log")" "new-session -d -s auto-tickets" "starts tmux session auto-tickets"
out=$(m1 start-remote --limit 1 --days 1 --scope both --model opencode-go/deepseek-v4.1-flash --chat-id 555); rc=$?
assert_eq 0 "$rc" "a second start-remote is a no-op"
assert_contains "$out" "already running" "and says it is already running"
rm -f "$SANDBOX/tmux-up"
printf 'other-9' > "$SANDBOX/jira/ECFX-4.account"
printf 'Other Person' > "$SANDBOX/jira/ECFX-4.assignee"

FAKE_QUEUE='{"tickets":[{"key":"ECFX-1","summary":"Parser drops trailing colon","repo":"ecfx-backend","why":"small parser fix"},{"key":"ECFX-2","summary":"Blocked thing","repo":"ecfx-backend","why":"looks small"},{"key":"ECFX-3","summary":"Missing repo","repo":"ecfx-missing","why":"looks small"},{"key":"ECFX-4","summary":"Someone else has it","repo":"ecfx-backend","why":"small"}]}' \
  m1 run "$runid" > "$SANDBOX/run.out" 2>&1; rc=$?
assert_eq 0 "$rc" "remote run exits 0"
assert_eq "done" "$(jq -r .status "$STATE/runs/$runid/state.json")" "run state is done"
assert_eq "4" "$(jq '.queue | length' "$STATE/runs/$runid/state.json")" "queue has 4 tickets"
assert_eq "4" "$(jq '.results | length' "$STATE/runs/$runid/state.json")" "all 4 got a result"
assert_eq "done" "$(jq -r '.results[] | select(.key=="ECFX-1") | .status' "$STATE/runs/$runid/state.json")" "ECFX-1 done"
assert_eq "https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/11" "$(jq -r '.results[] | select(.key=="ECFX-1") | .mr' "$STATE/runs/$runid/state.json")" "ECFX-1 MR recorded"
assert_eq "blocked" "$(jq -r '.results[] | select(.key=="ECFX-2") | .status' "$STATE/runs/$runid/state.json")" "ECFX-2 blocked"
assert_eq "needs a product decision" "$(jq -r '.results[] | select(.key=="ECFX-2") | .reason' "$STATE/runs/$runid/state.json")" "blocked reason recorded"
assert_eq "skipped" "$(jq -r '.results[] | select(.key=="ECFX-3") | .status' "$STATE/runs/$runid/state.json")" "missing repo skipped"
assert_contains "$(jq -r '.results[] | select(.key=="ECFX-3") | .reason' "$STATE/runs/$runid/state.json")" "missing local repo" "skip reason names the repo"
assert_eq "skipped" "$(jq -r '.results[] | select(.key=="ECFX-4") | .status' "$STATE/runs/$runid/state.json")" "assigned to someone else skipped"
assert_contains "$(jq -r '.results[] | select(.key=="ECFX-4") | .reason' "$STATE/runs/$runid/state.json")" "assigned to Other Person" "skip reason names assignee"

assert_contains "$(cat "$SANDBOX/jira.log")" "PUT issue/ECFX-1/assignee" "unassigned ticket is claimed"
assert_contains "$(cat "$SANDBOX/jira.log")" "PUT issue/ECFX-2/assignee" "second eligible ticket is claimed"
assert_lacks "$(cat "$SANDBOX/jira.log")" "issue/ECFX-3/assignee" "missing-repo ticket is not claimed"
assert_contains "$(cat "$SANDBOX/ticket-move.log")" "ECFX-1 In Progress --by auto-tickets" "ticket is moved to In Progress"
assert_contains "$(cat "$SANDBOX/wt.log")" "add ecfx-backend ECFX-1 dmitry/ECFX-1_parser-drops-trailing-colon" "wt add uses repo, key and conventional branch"
assert_contains "$(cat "$SANDBOX/pi.log")" "--no-mcp --no-session" "pi runs headless without MCP"
assert_contains "$(cat "$SANDBOX/pi.log")" "--append-system-prompt $STATE/runs/$runid/unattended.md" "unattended system prompt is passed"
assert_contains "$(cat "$SANDBOX/pi.log")" "--skill $H/.pi/agent/skills-team" "team skills are made available"
assert_contains "$(cat "$STATE/runs/$runid/auto-tickets-ship.md")" "never ask a question or wait for approval" "ticket template is self-contained and unattended"
assert_contains "$(cat "$STATE/runs/$runid/auto-tickets-ship.md")" "review-local.md" "ticket template uses the read-only local review"
assert_lacks "$(cat "$STATE/runs/$runid/auto-tickets-ship.md")" "handle-ticket" "ticket template no longer names the removed skill"
assert_contains "$(cat "$STATE/runs/$runid/auto-tickets-ship.md")" "DO NOT run \`mr-ship\` itself" "ticket template leaves the MR in draft"
assert_contains "$(cat "$STATE/runs/$runid/auto-tickets-discover.md")" "find-auto-tickets" "discovery prompt uses the skill"
assert_eq "ECFX-1" "$(jq -r .results[0].key "$STATE/runs/$runid/state.json")" "tickets run in queue order"
assert_contains "$(cat "$STATE/runs/$runid/messages.jsonl")" "ECFX-1: DONE — https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/11" "done message queued"
assert_contains "$(cat "$STATE/runs/$runid/messages.jsonl")" "ECFX-2: BLOCKED — needs a product decision" "blocked message queued"
assert_contains "$(cat "$STATE/runs/$runid/messages.jsonl")" "ECFX-3: SKIPPED —" "skipped message queued"
assert_contains "$(cat "$STATE/runs/$runid/messages.jsonl")" "finished (done): 1 done, 1 blocked, 0 failed, 2 skipped" "final summary message queued"
assert_contains "$(cat "$STATE/runs/$runid/report.md")" "ECFX-1" "report lists tickets"
assert_contains "$(cat "$STATE/runs/$runid/report.md")" "https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/11" "report carries MR URL"
assert_eq "$(cat "$STATE/runs/$runid/report.md")" "$(cat "$H/wiki/work/auto-tickets/$runid.md")" "report is copied to the wiki"
out=$(m1 status-remote "$runid")
assert_contains "$out" "status: done" "status-remote reports done"
assert_contains "$out" "ECFX-1: done https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/11" "status-remote lists results"
out=$(m1 report-remote "$runid")
assert_contains "$out" "# Auto-tickets run $runid" "report-remote prints the report"
out=$(m1 stop-remote "$runid")
assert_contains "$out" "stop requested" "stop-remote touches the stop flag"
[ -f "$STATE/runs/$runid/stop-request" ] && pass "stop-request exists" || fail "stop-request exists" "missing"

echo "auto-tickets (M1 edge cases)"
# A run stopped before its first ticket: queue exists but stop-request is present.
rm -f "$SANDBOX/tmux-up"
out=$(m1 start-remote --limit 2 --days 7 --scope both --model opencode-go/deepseek-v4.1-flash --chat-id 555)
runid2="$(bash -c 'sed -n "s/^started run \([^ ]*\).*/\1/p" <<< "$1"' _ "$out")"
rm -f "$SANDBOX/tmux-up"
touch "$STATE/runs/$runid2/stop-request"
FAKE_QUEUE='{"tickets":[{"key":"ECFX-5","summary":"Should not run","repo":"ecfx-backend","why":"x"}]}' \
  m1 run "$runid2" >/dev/null 2>&1; rc=$?
assert_eq 0 "$rc" "stopped run exits 0"
assert_eq "stopped" "$(jq -r .status "$STATE/runs/$runid2/state.json")" "stop-request stops before tickets"
assert_eq "0" "$(jq '.results | length' "$STATE/runs/$runid2/state.json")" "no ticket started"

# Discovery failure.
out=$(m1 start-remote --limit 1 --days 7 --scope both --model opencode-go/deepseek-v4.1-flash --chat-id 555)
runid3="$(bash -c 'sed -n "s/^started run \([^ ]*\).*/\1/p" <<< "$1"' _ "$out")"
rm -f "$SANDBOX/tmux-up"
FAKE_QUEUE='not json' m1 run "$runid3" >/dev/null 2>&1; rc=$?
assert_eq 1 "$rc" "bad discovery queue fails the run"
assert_eq "failed" "$(jq -r .status "$STATE/runs/$runid3/state.json")" "state is failed"
assert_contains "$(jq -r .error "$STATE/runs/$runid3/state.json")" "queue.json" "error names the queue"
assert_contains "$(cat "$STATE/runs/$runid3/messages.jsonl")" "FAILED" "failure is queued for notification"

# wt add failure continues to the next ticket.
out=$(m1 start-remote --limit 1 --days 7 --scope both --model opencode-go/deepseek-v4.1-flash --chat-id 555)
runid4="$(bash -c 'sed -n "s/^started run \([^ ]*\).*/\1/p" <<< "$1"' _ "$out")"
rm -f "$SANDBOX/tmux-up"
FAKE_QUEUE='{"tickets":[{"key":"ECFX-6","summary":"wt fails","repo":"ecfx-backend","why":"x"}]}' FAKE_WT_FAIL="ECFX-6" \
  m1 run "$runid4" >/dev/null 2>&1; rc=$?
assert_eq 0 "$rc" "wt failure still completes the run"
assert_eq "failed" "$(jq -r '.results[0].status' "$STATE/runs/$runid4/state.json")" "wt failure is a failed result"
assert_contains "$(jq -r '.results[0].reason' "$STATE/runs/$runid4/state.json")" "wt add failed" "reason names wt add"

# Discover-only stops before working any ticket.
out=$(m1 start-remote --limit 1 --days 7 --scope both --model opencode-go/deepseek-v4.1-flash --chat-id 555 --discover-only)
runid6="$(bash -c 'sed -n "s/^started run \([^ ]*\).*/\1/p" <<< "$1"' _ "$out")"
rm -f "$SANDBOX/tmux-up"
FAKE_QUEUE='{"tickets":[{"key":"ECFX-8","summary":"Discover only","repo":"ecfx-backend","why":"x"}]}' \
  m1 run "$runid6" >/dev/null 2>&1; rc=$?
assert_eq 0 "$rc" "discover-only run exits 0"
assert_eq "done" "$(jq -r .status "$STATE/runs/$runid6/state.json")" "discover-only state is done"
assert_eq "0" "$(jq '.results | length' "$STATE/runs/$runid6/state.json")" "discover-only works no ticket"
assert_eq "1" "$(jq '.queue | length' "$STATE/runs/$runid6/state.json")" "discover-only keeps the queue"
assert_contains "$(cat "$STATE/runs/$runid6/messages.jsonl")" "Discover-only; no tickets worked" "discover-only message queued"

# Timeout.
out=$(m1 start-remote --limit 1 --days 7 --scope both --model opencode-go/deepseek-v4.1-flash --chat-id 555)
runid5="$(bash -c 'sed -n "s/^started run \([^ ]*\).*/\1/p" <<< "$1"' _ "$out")"
rm -f "$SANDBOX/tmux-up"
cat > "$STUBS/slow-pi" <<'EOF'
#!/bin/bash
if [ "$1" = "auth" ]; then echo ready; exit 0; fi
if [ "$1" = "--list-models" ]; then echo "opencode-go  deepseek-v4.1-flash  1M"; exit 0; fi
tmpl=""; prev=""; for a in "$@"; do [ "$prev" = "--prompt-template" ] && tmpl="$a"; prev="$a"; done
if [ "$(basename "$tmpl")" = "auto-tickets-discover.md" ]; then
  printf '%s\n' '{"tickets":[{"key":"ECFX-7","summary":"slow","repo":"ecfx-backend","why":"x"}]}' > "$(dirname "$tmpl")/queue.json"
  exit 0
fi
sleep 30
EOF
chmod +x "$STUBS/slow-pi"
( PATH="$STUBS:$PATH" HOME="$H" AUTO_TICKETS_STATE="$STATE" AUTO_TICKETS_DOTFILES="$H/projects/dotfiles" \
  PROJECTS_DIR="$H/projects" AUTO_TICKETS_WORKTREES="$WORKTREES" WORKTREES="$WORKTREES" WIKI_DIR="$H/wiki" AUTO_TICKETS_NOTIFY="$STUBS/notify-telegram" \
  AUTO_TICKETS_PI_BIN="$STUBS/slow-pi" AUTO_TICKETS_NO_PULL=1 AUTO_TICKETS_NO_PLINK=1 AUTO_TICKETS_NO_REPOS_SYNC=1 \
  AUTO_TICKETS_POLL=0.05 AUTO_TICKET_TIMEOUT=1 AUTO_DISCOVERY_TIMEOUT=5 \
  PI_LOG="$SANDBOX/pi.log" JIRA_LOG="$SANDBOX/jira.log" JIRA_FAKE="$SANDBOX/jira" \
  TICKET_MOVE_LOG="$SANDBOX/ticket-move.log" GLAB_LOG="$SANDBOX/glab.log" WT_LOG="$SANDBOX/wt.log" \
  NOTIFY_LOG="$SANDBOX/notify.log" "$CMD" run "$runid5" ) >/dev/null 2>&1; rc=$?
assert_eq 0 "$rc" "timed-out ticket run still finishes"
assert_eq "failed" "$(jq -r '.results[0].status' "$STATE/runs/$runid5/state.json")" "timeout is a failed result"
assert_contains "$(jq -r '.results[0].reason' "$STATE/runs/$runid5/state.json")" "timed out after 1s" "timeout reason recorded"

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

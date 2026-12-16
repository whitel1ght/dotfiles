#!/bin/bash
# Offline tests for bin/notify-telegram with a stub curl and no real secrets.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CMD="$TEST_DIR/notify-telegram"
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }

assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_lacks() { case "$1" in *"$2"*) fail "$3" "[$2] unexpectedly in [$1]" ;; *) pass "$3" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${SANDBOX:?}"' EXIT
STUBS="$SANDBOX/stubs"; mkdir -p "$STUBS"
printf '#!/bin/bash\nexit 1\n' > "$STUBS/secret"; chmod +x "$STUBS/secret"
cat > "$STUBS/curl" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "$CURL_LOG"
cat > "$CURL_STDIN"
if [ -n "${CURL_FAIL:-}" ]; then echo "curl: (7) Failed to connect" >&2; exit 7; fi
if [ -n "${CURL_BODY:-}" ]; then printf '%s' "$CURL_BODY"; else printf '{"ok":true}'; fi
printf '\n%s\n' "${CURL_CODE:-200}"
EOF
chmod +x "$STUBS/curl"
run() { ( PATH="$STUBS:$PATH" CURL_LOG="$SANDBOX/curl.log" CURL_STDIN="$SANDBOX/stdin.txt" TELEGRAM_BOT_TOKEN="${TOKEN-FAKE_TOKEN}" "$CMD" "$@" ) 2>&1; }

out=$(run --chat-id 123 "hello world"); rc=$?
assert_eq 0 "$rc" "sends a message"
assert_eq "" "$out" "quiet on success"
assert_contains "$(cat "$SANDBOX/curl.log")" "https://api.telegram.org/botFAKE_TOKEN/sendMessage" "uses the bot sendMessage endpoint"
assert_contains "$(cat "$SANDBOX/curl.log")" "--data-urlencode chat_id=123" "passes the chat id"
assert_contains "$(cat "$SANDBOX/curl.log")" "--data-urlencode text@-" "pipes the text through stdin"
assert_lacks "$out" "FAKE_TOKEN" "never prints the token"
assert_contains "$(cat "$SANDBOX/stdin.txt")" "hello world" "the message reaches curl on stdin"

: > "$SANDBOX/curl.log"
out=$(printf 'from stdin\nline 2' | run --chat-id 42); rc=$?
assert_eq 0 "$rc" "reads stdin when no arguments"
assert_contains "$(cat "$SANDBOX/stdin.txt")" "from stdin" "stdin reaches curl"

: > "$SANDBOX/curl.log"
out=$(run --chat-id 123 --dry-run "not sent"); rc=$?
assert_eq 0 "$rc" "dry run exits 0"
assert_contains "$out" "would send to 123" "dry run prints the target"
assert_eq "" "$(cat "$SANDBOX/curl.log")" "dry run calls no curl"

# Chat id from decisions telegram.json when --chat-id is absent.
mkdir -p "$SANDBOX/run-day/decisions"
printf '{"chat_id": 987, "enabled": true}\n' > "$SANDBOX/run-day/decisions/telegram.json"
out=$(PATH="$STUBS:$PATH" RUN_DAY_STATE_DIR="$SANDBOX/run-day" TELEGRAM_BOT_TOKEN=FAKE CURL_LOG="$SANDBOX/curl.log" CURL_STDIN="$SANDBOX/stdin.txt" "$CMD" "from config" 2>&1); rc=$?
assert_eq 0 "$rc" "falls back to telegram.json chat id"
assert_contains "$(cat "$SANDBOX/curl.log")" "chat_id=987" "uses that chat id"

# Telegram refusal.
: > "$SANDBOX/curl.log"
out=$(CURL_BODY='{"ok":false,"description":"Bad Request: chat not found"}' CURL_CODE=400 run --chat-id 123 "nope"); rc=$?
assert_eq 1 "$rc" "Telegram refusal exits 1"
assert_contains "$out" "Telegram returned HTTP 400" "names the HTTP status"
assert_contains "$out" "chat not found" "shows Telegram's description"
assert_lacks "$out" "FAKE_TOKEN" "keeps the token out of errors"

# curl network failure.
out=$(CURL_FAIL=1 run --chat-id 123 "nope"); rc=$?
assert_eq 1 "$rc" "curl failure exits 1"
assert_contains "$out" "curl failed" "says curl failed"

# Missing token.
out=$(PATH="$STUBS:$PATH" CURL_LOG="$SANDBOX/curl.log" CURL_STDIN="$SANDBOX/stdin.txt" TELEGRAM_BOT_TOKEN= "$CMD" --chat-id 123 "x" 2>&1); rc=$?
assert_eq 1 "$rc" "missing token exits 1"
assert_contains "$out" "DECISIONS_TELEGRAM_BOT missing" "names the secret"

# Missing chat id.
out=$(PATH="$STUBS:$PATH" TELEGRAM_BOT_TOKEN=FAKE HOME="$SANDBOX/empty-home" "$CMD" "x" 2>&1); rc=$?
assert_eq 2 "$rc" "missing chat id exits 2"
assert_contains "$out" "no chat id" "explains how to supply one"

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

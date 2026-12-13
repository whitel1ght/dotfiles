#!/bin/bash
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" > "$TEST_ROOT/args"\n/usr/bin/tee "$TEST_ROOT/input" >/dev/null\n' > "$TMP/bin/friction"
chmod +x "$TMP/bin/friction"
export TEST_ROOT="$TMP" PATH="$TMP/bin:$PATH"
jq -e '.hooks.PostToolUseFailure | any(.[]; any(.hooks[]; .type == "command" and (.command | contains("capture-failure.sh"))))' "$ROOT/hooks/hooks.json" >/dev/null
printf '%s\n' '{"session_id":"sid","tool_use_id":"tool-1","tool_name":"Bash","tool_input":{"command":"private"},"error":"private"}' | bash "$ROOT/hooks/capture-failure.sh"
for i in 1 2 3 4 5 6 7 8 9 10; do [ -s "$TMP/input" ] && break; sleep .1; done
[ "$(<"$TMP/args")" = capture ]
jq -e '.harness == "claude" and .session == "sid" and .call_id == "tool-1" and .tool == "Bash" and (.ts | test("Z$")) and (keys | sort == ["call_id","harness","session","tool","ts"])' "$TMP/input" >/dev/null
printf '%s\n' '{}' | bash "$ROOT/hooks/capture-failure.sh"
echo 'capture-failure: ok'

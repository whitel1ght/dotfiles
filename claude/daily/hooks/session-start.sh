#!/usr/bin/env bash
# SessionStart: standing directions and the system map on every start; also today's
# /run-day context on compact|resume. Silent when there is no context.
set -euo pipefail

command -v node >/dev/null 2>&1 || exit 0
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${RUN_DAY_STATE_DIR:-$HOME/.local/state/run-day}"
WIKI="${WIKI_DIR:-$HOME/wiki}"
TODAY="${RUN_DAY_DATE:-$(date +%F)}"
STATE="$STATE_DIR/$TODAY.md"
INBOX="$STATE_DIR/inbox"
PLAYBOOK="${CLAUDE_PLUGIN_ROOT:-the daily plugin}/commands/run-day.md"
SYSTEM_MAP="${SYSTEM_MAP:-$WIKI/work/system/map.md}"

pending=0
if [ "${1:-}" = directions ] || [ ! -f "$STATE" ]; then
  STATE=""
elif [ -d "$INBOX" ]; then
  pending="$(find "$INBOX" -maxdepth 1 -type f -name '[0-9]*T[0-9]*-*-????.md' | wc -l | tr -d ' ')"
fi

FRICTION_LEDGER_BIN="${FRICTION_LEDGER_BIN:-$(command -v friction-ledger 2>/dev/null || echo "$HOME/.local/bin/friction-ledger")}"
directions=""
if [ -x "$FRICTION_LEDGER_BIN" ]; then
  directions="$("$FRICTION_LEDGER_BIN" directions render 2>/dev/null || true)"
fi

# Run a Node entry point that imports the plugin's TS modules directly.
printf '%s' "$directions" | node "$HOOK_DIR/session-context.mjs" \
  "$TODAY" "$PLAYBOOK" "$STATE" "$WIKI/diary/$TODAY.md" "$INBOX" "$pending" "$SYSTEM_MAP" 2>/dev/null |
  jq -Rs 'select(length > 0) | {hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: .}}' || true

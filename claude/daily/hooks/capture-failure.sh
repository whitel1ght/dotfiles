#!/usr/bin/env bash
# PostToolUseFailure: keep only transcript identity, never the input or error.
[ -z "${FRICTION_LIVE_WORKER:-}" ] || exit 0
{
  jq -c --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{harness:"claude",session:.session_id,call_id:.tool_use_id,tool:.tool_name,ts:$ts}' |
    friction capture
} >/dev/null 2>&1 || true
exit 0

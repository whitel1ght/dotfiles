#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
export FRICTION_WIKI="$TMP/ledger"
mkdir -p "$FRICTION_WIKI" "$TMP/bin"
printf '#!/bin/sh\necho "$TEST_DATE"\n' > "$TMP/bin/date"
chmod +x "$TMP/bin/date"
export PATH="$TMP/bin:$PATH" TEST_DATE=2026-11-11
LEDGER="$ROOT/bin/friction-ledger"
DIRS="$FRICTION_WIKI/directions.md"

# --through validates dates, writes an explicit marker, and adds nothing on failure.
[[ "$("$LEDGER" directions add --rule 'One time' --date 2026-11-06 --through 2026-11-11)" == D-001 ]] || fail "add with --through"
grep -Fq '| D-001 | One time | global | 2026-11-06 | through: 2026-11-11 | active |' "$DIRS" || fail "through marker in source cell"
"$LEDGER" directions add --rule 'Conditional until done 2026-11-11' --date 2026-11-06 >/dev/null
before="$(cat "$DIRS")"
if "$LEDGER" directions add --rule invalid --through 2026-02-30 >/dev/null 2>&1; then fail "invalid --through accepted"; fi
if "$LEDGER" directions add --rule invalid --through '2026-11-11 extra' >/dev/null 2>&1; then fail "malformed --through accepted"; fi
[[ "$(cat "$DIRS")" == "$before" ]] || fail "invalid --through changed the ledger"

printf '%s\n' \
  '| D-030 | Historical one time | start-day | 2026-11-06 | quote — through: 2026-11-11 | active |' \
  '| D-044 | Conditional rule | start-day | 2026-11-06 | quote | active |' \
  '| D-046 | Model policy | global | 2026-11-06 | quote | active |' \
  '| D-050 | Malformed date | global | 2026-11-06 | quote — through: 2026-02-30 | active |' \
  '| D-060 | Docs one | docs | 2026-11-06 | quote — through: 2026-11-11 | active |' \
  '| D-061 | Docs two | docs | 2026-11-06 | quote | active |' \
  '| D-062 | Docs three | docs | 2026-11-06 | quote | active |' \
  '| D-063 | Fresh first | global | 2026-11-11 | quote | active |' \
  '| D-064 | Fresh second | global | 2026-11-12 | quote | active |' >> "$DIRS"

# Through-date is inclusive; the day after hides the row but keeps its history.
BEFORE="$("$LEDGER" directions render)"
[[ "$BEFORE" == *'One time'* && "$BEFORE" == *'Historical one time'* ]] || fail "active through its date"
[[ "$BEFORE" == *'Conditional until done'* && "$BEFORE" == *'Conditional rule'* && "$BEFORE" == *'Model policy'* && "$BEFORE" == *'Malformed date'* ]] || fail "conditional, undated and malformed rows stay active"
printf '{"groups":[]}' > "$TMP/empty.json"
"$LEDGER" diary-section --date 2026-11-11 --mine-json "$TMP/empty.json" | grep -Fq '3 active directions share the scope "docs"' || fail "diary counts active docs"

export TEST_DATE=2026-11-12
AFTER="$("$LEDGER" directions render)"
[[ "$AFTER" != *'One time'* && "$AFTER" != *'Historical one time'* ]] || fail "expired rows hidden"
[[ "$AFTER" != *'Docs one'* ]] || fail "expired docs row hidden"
[[ "$AFTER" == *'Conditional until done'* && "$AFTER" == *'Conditional rule'* && "$AFTER" == *'Model policy'* && "$AFTER" == *'Malformed date'* ]] || fail "conditional, undated and malformed rows preserved"
[[ "$AFTER" == *'Docs two'* && "$AFTER" == *'Docs three'* ]] || fail "unexpired docs rows preserved"
grep -Fq '| D-030 | Historical one time | start-day | 2026-11-06 | quote — through: 2026-11-11 | active |' "$DIRS" || fail "history retained"
if "$LEDGER" diary-section --date 2026-11-12 --mine-json "$TMP/empty.json" | grep -Fq 'share the scope "docs"'; then fail "diary counts expired direction"; fi

# An expired rule can be learned again as a new active direction.
NEW="$("$LEDGER" directions add --rule 'One time' --date 2026-11-12)"
[[ "$NEW" != D-001 && "$NEW" != D-030 ]] || fail "expired rule not re-added"
[[ "$("$LEDGER" directions render)" == *'- One time'* ]] || fail "re-added rule active"
echo 'directions expiration: passed'

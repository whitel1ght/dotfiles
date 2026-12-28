#!/bin/bash
# Tests for the review-local playbooks (claude/commands and pi/prompts twins):
# unresolved discussions come from `glab mr view --unresolved`, not a
# `glab api .../discussions` GET. Reads files only: no network, no model.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${COMMANDS_TEST_ROOT:-$(dirname "$TEST_DIR")}"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }

for f in claude/commands/review-local.md pi/prompts/review-local.md; do
  echo "$f"
  file="$ROOT/$f"
  if [ ! -f "$file" ]; then fail "exists" "$file missing"; continue; fi
  hit="$(grep -nE 'glab api.*/discussions' "$file")"
  if [ -z "$hit" ]; then pass "no glab api read of /discussions"; else fail "no glab api read of /discussions" "$hit"; fi
  if grep -q -- '--unresolved' "$file"; then pass "reads unresolved threads with --unresolved"; else fail "reads unresolved threads with --unresolved" "[--unresolved] not in $f"; fi
  if grep -qF 'dependent shell calls sequentially' "$file" && ! grep -qF 'no parallel Bash' "$file"; then
    pass "dependent shell steps stay sequential without banning parallel independent reads"
  else
    fail "dependent shell steps stay sequential without banning parallel independent reads" "heading in $f"; fi
  if grep -qF 'Unknown CLI syntax' "$file"; then pass "pairs unknown CLI syntax with a probe"; else fail "pairs unknown CLI syntax with a probe" "[Unknown CLI syntax] not in $f"; fi
done

for f in claude/commands/orchestrate.md pi/prompts/orchestrate.md; do
  echo "$f"
  file="$ROOT/$f"
  if [ "$f" = claude/commands/orchestrate.md ]; then
    heavy="claude/orchestrate-heavy.md"  # pi has no superpowers: lean only, no heavy file
    if [ -s "$ROOT/$heavy" ] && grep -qF "/$heavy" "$file"; then
      pass "links to $heavy"
    else
      fail "links to $heavy" "missing reference or link in $f"
    fi
  elif grep -qF 'superpowers:' "$file" || [ -e "$ROOT/pi/orchestrate-heavy.md" ]; then
    fail "pi twin stays lean (no superpowers heavy route)" "heavy route crept into the pi twin"
  else
    pass "pi twin stays lean (no superpowers heavy route)"
  fi
  for needle in 'git diff --stat' 'dependent pieces in order' 'independent pieces in parallel'; do
    if grep -qF -- "$needle" "$file"; then pass "has $needle"; else fail "has $needle" "[$needle] not in $f"; fi
  done
done

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

# Shared helpers for the structure tests of prompt files. Source it; do not run it.
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
# has <file> <fixed string> <label>
has() { grep -qF -- "$2" "$1" && pass "$3" || fail "$3" "[$2] missing from $1"; }
# lacks <file> <fixed string> <label>
lacks() { grep -qF -- "$2" "$1" && fail "$3" "[$2] unexpectedly in $1" || pass "$3"; }
# frontmatter_has <file> <key>
frontmatter_has() {
  awk 'NR==1 && $0!="---"{exit 1} NR>1 && $0=="---"{exit 0} NR>1{print}' "$1" | grep -q "^$2:" \
    && pass "$1 frontmatter has $2" || fail "frontmatter $2" "missing in $1"
}
# playbook_loads <adapter> <body> <relative path> <runtime path>
playbook_loads() {
  has "$1" 'Read the entire shared playbook at' "$1 explicitly loads the playbook"
  has "$1" 'before taking any workflow action' "$1 loads the playbook before acting"
  has "$1" "\`$4\`" "$1 names the runtime path"
  has "$1" "\`$3\`" "$1 names the adapter-relative path"
  [ "$(dirname "$1")/$3" -ef "$2" ] && pass "$1 resolves to the shared playbook" \
    || fail "$1 resolves to the shared playbook" "[$3] does not resolve to $2"
}
finish() { echo; echo "passed: $PASS  failed: $FAIL"; [ "$FAIL" -eq 0 ]; }

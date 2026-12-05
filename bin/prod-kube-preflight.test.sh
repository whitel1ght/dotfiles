#!/bin/bash
# Tests for bin/prod-kube-preflight. kubectl, duploctl and decide are stubs first on PATH, so no
# cluster, Duplo portal or real decision queue is touched.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/prod-kube-preflight"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_has() { case "$2" in *"$1"*) pass "$3" ;; *) fail "$3" "[$1] not in [$2]" ;; esac; }
assert_not_has() { case "$2" in *"$1"*) fail "$3" "leaked [$1] in [$2]" ;; *) pass "$3" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap '[ -f "$SANDBOX/sleep.pid" ] && kill -9 "$(cat "$SANDBOX/sleep.pid")" 2>/dev/null; rm -rf "${SANDBOX:?}"' EXIT

assert_has 'PROD_KUBE_PREFLIGHT_LIMIT:-15' "$(cat "$SCRIPT" 2>/dev/null)" "the default limit is 15 s"

cat >"$SANDBOX/kubectl" <<'EOF2'
#!/bin/sh
case "${STUB_KUBECTL_SHAPE:-duploctl}" in
  other)
    cat <<'JSON'
{"contexts":[{"name":"prod01","context":{"user":"prod01"}}],
 "users":[{"name":"prod01","user":{"exec":{"command":"/bin/sh","args":["-c","duploctl jit k8s --interactive"]}}}]}
JSON
    ;;
  nointeractive)
    cat <<'JSON'
{"contexts":[{"name":"prod01","context":{"user":"prod01"}}],
 "users":[{"name":"prod01","user":{"exec":{"command":"duploctl","args":["jit","k8s","--host","https://duplo.example","--tenant","prod01"]}}}]}
JSON
    ;;
  *)
    cat <<'JSON'
{"contexts":[{"name":"prod01","context":{"user":"prod01"}}],
 "users":[{"name":"prod01","user":{"exec":{"command":"duploctl","args":["jit","k8s","--host","https://duplo.example","--tenant","prod01","--interactive"]}}}]}
JSON
    ;;
esac
EOF2
cat >"$SANDBOX/duploctl" <<EOF2
#!/bin/sh
echo "\$\$" >"$SANDBOX/duplo.pid"
echo x >>"$SANDBOX/duplo.calls"
if [ -n "\${STUB_LEAK:-}" ]; then
  echo "token=\$STUB_LEAK host=duplo.example cache=$SANDBOX/cache" >&2
fi
case "\$STUB_DUPLO" in
  reject) echo; exit 145 ;;
  forbid) echo "Unauthorized: "; exit 147 ;;
  reject_text) echo "Error: 401 Unauthorized" >&2; exit 1 ;;
  hang) sleep 300 & echo \$! >"$SANDBOX/sleep.pid"; wait ;;
  fail) echo "connection refused" >&2; exit 1 ;;
  *)
    if [ -n "\${STUB_WRITE_CACHE:-}" ]; then
      printf '{"Version":"v1","DuploToken":"x","Expiration":"%s"}\n' "\$STUB_EXP" >"$SANDBOX/cache/duplo.example,duplo-creds.json"
      printf '{"status":{"token":"%s","expirationTimestamp":"%s"}}\n' "\${STUB_TOKEN:-t}" "\$STUB_EXP" >"$SANDBOX/cache/duplo.example,plan,prod01,k8s-creds.json"
    fi
    printf '{"status":{"token":"%s","expirationTimestamp":"%s"}}\n' "\${STUB_TOKEN:-t}" "\$STUB_EXP"
    ;;
esac
EOF2
cat >"$SANDBOX/decide" <<EOF2
#!/bin/sh
echo "\$*" >>"$SANDBOX/decide.calls"
[ "\$1" = add ] && cat >>"$SANDBOX/decide.calls"
if [ "\$1" = list ]; then
  cat "$SANDBOX/open.json"
  if [ -f "$SANDBOX/big" ]; then head -c 300000 /dev/zero | tr '\\0' 'x'; fi
fi
EOF2
CACHE="$SANDBOX/cache"; mkdir -p "$CACHE"
# cache fixtures: portal token and k8s credential expiry, as offsets in seconds from now
iso() { date -u -r "$(( $(date -u +%s) + $1 ))" +%Y-%m-%dT%H:%M:%S+00:00; }
setcache() {
  rm -f "$CACHE"/*
  [ -n "${1:-}" ] && printf '{"Version":"v1","DuploToken":"x","Expiration":"%s"}\n' "$(iso "$1")" >"$CACHE/duplo.example,duplo-creds.json"
  [ -n "${2:-}" ] && printf '{"status":{"token":"x","expirationTimestamp":"%s"}}\n' "$(iso "$2")" >"$CACHE/duplo.example,plan,prod01,k8s-creds.json"
  return 0
}
# unsigned JWT with exp = now + $1 seconds, base64url payload without padding
jwt() {
  local p; p="$(printf '{"exp":%s,"sub":"u"}' "$(( $(date -u +%s) + $1 ))" | base64 | tr -d '=\n' | tr '+/' '-_')"
  echo "eyJhbGciOiJub25lIn0.$p.sig"
}
# portal expiry offset (empty: no file), k8s JWT offset, k8s stamp offset: stamp mislabelled like duploctl's
setjwtcache() {
  rm -f "$CACHE"/*
  [ -n "${1:-}" ] && printf '{"Version":"v1","DuploToken":"x","Expiration":"%s"}\n' "$(iso "$1")" >"$CACHE/duplo.example,duplo-creds.json"
  printf '{"status":{"token":"%s","expirationTimestamp":"%s"}}\n' "$(jwt "$2")" "$(iso "$3")" >"$CACHE/duplo.example,plan,prod01,k8s-creds.json"
  return 0
}
K8S_FILE="$CACHE/duplo.example,plan,prod01,k8s-creds.json"
chmod +x "$SANDBOX/kubectl" "$SANDBOX/duploctl" "$SANDBOX/decide"

# mode, expiry, limit, script args... → runs the script; sets RC, OUT, CALLS (decide add calls), DUPLO_CALLS, SECS
run() {
  local mode="$1" expiry="$2" limit="$3"; shift 3
  : >"$SANDBOX/decide.calls"; rm -f "$SANDBOX/duplo.pid" "$SANDBOX/duplo.calls" "$SANDBOX/sleep.pid"
  [ -f "$SANDBOX/open.json" ] || echo '[]' >"$SANDBOX/open.json"
  local start=$SECONDS
  OUT="$(STUB_DUPLO="$mode" STUB_EXP="$expiry" STUB_TOKEN="${STUB_TOKEN:-t}" \
    STUB_KUBECTL_SHAPE="${STUB_KUBECTL_SHAPE:-duploctl}" STUB_LEAK="${STUB_LEAK:-}" \
    STUB_WRITE_CACHE="${STUB_WRITE_CACHE:-}" \
    PROD_KUBE_PREFLIGHT_LIMIT="$limit" PROD_KUBE_PREFLIGHT_LOGIN_LIMIT="${LOGIN_LIMIT:-$limit}" \
    DECIDE_BIN="$SANDBOX/decide" PROD_KUBE_PREFLIGHT_CACHE="$CACHE" \
    PATH="$SANDBOX:$PATH" bash "$SCRIPT" "$@" 2>&1 </dev/null)"
  RC=$?
  SECS=$((SECONDS - start))
  CALLS="$(grep -c '^add ' "$SANDBOX/decide.calls" || true)"
  DUPLO_CALLS="$(cat "$SANDBOX/duplo.calls" 2>/dev/null | wc -l | tr -d ' ')"
}

echo "hung duploctl (cache says valid)"
setcache 3600 3600
run hang "" 2
assert_eq "3" "$RC" "exits 3"
[ "$SECS" -le 6 ] && pass "within the limit (${SECS}s)" || fail "within the limit" "took ${SECS}s"
assert_has "duploctl jit k8s --host https://duplo.example --tenant prod01 --interactive" "$OUT" "prints the login line"
assert_eq "1" "$CALLS" "files one card"
assert_has "You run" "$(cat "$SANDBOX/decide.calls")" "the option names who acts"
pid="$(cat "$SANDBOX/duplo.pid" 2>/dev/null)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then fail "hung stub is killed" "pid $pid alive"; else pass "hung stub is killed"; fi
spid="$(cat "$SANDBOX/sleep.pid" 2>/dev/null)"
if [ -n "$spid" ] && ! kill -0 "$spid" 2>/dev/null; then pass "no orphan: the stub's child is dead"; else fail "no orphan" "child pid [$spid] alive or not recorded"; fi

echo "open card already there"
echo '[{"question":"Duplo sign-in expired for kubectl prod01: sign in again?"}]' >"$SANDBOX/open.json"
run hang "" 2
assert_eq "3" "$RC" "still exits 3"
assert_eq "0" "$CALLS" "files no second card"
echo '[]' >"$SANDBOX/open.json"

echo "open card with a large open queue"
echo '[{"question":"Duplo sign-in expired for kubectl prod01: sign in again?"}]' >"$SANDBOX/open.json"
: >"$SANDBOX/big"
run hang "" 2
assert_eq "0" "$CALLS" "files no second card when decide list output exceeds the pipe buffer"
rm -f "$SANDBOX/big"; echo '[]' >"$SANDBOX/open.json"

echo "expired cache"
for c in "-60 -60" "-60 " " " ; do
  # shellcheck disable=SC2086
  setcache $c
  run ok "2099-01-01T00:00:00Z" 2
  assert_eq "3" "$RC" "exits 3 (cache '$c')"
  [ ! -f "$SANDBOX/duplo.calls" ] && pass "duploctl never started" || fail "duploctl never started" "it ran"
  assert_has "Run in a terminal" "$OUT" "prints the login line"
  assert_eq "1" "$CALLS" "files one card"
done

echo "valid k8s credential, expired portal token"
setcache -60 3600
run ok "2099-01-01T00:00:00Z" 2
assert_eq "0" "$RC" "exits 0"

echo "valid session"
setcache 3600 3600
run ok "2099-01-01T00:00:00Z" 2
assert_eq "0" "$RC" "exits 0"
assert_eq "0" "$CALLS" "files no card"

echo "expired session"
run ok "2020-01-01T00:00:00Z" 2
assert_eq "3" "$RC" "exits 3"
assert_has "Run in a terminal" "$OUT" "prints the login line"
assert_eq "1" "$CALLS" "files one card"

echo "stale k8s JWT under a stamp that looks valid (local time labelled UTC), portal expired"
setjwtcache -60 -1020 10800
run ok "2099-01-01T00:00:00Z" 2
assert_eq "3" "$RC" "exits 3"
[ ! -f "$SANDBOX/duplo.calls" ] && pass "duploctl never started" || fail "duploctl never started" "it ran"
assert_has "$K8S_FILE" "$OUT" "names the k8s cache file to remove"
assert_has "keeps serving" "$OUT" "says duploctl serves the stale cache"
assert_eq "1" "$CALLS" "files one card"
assert_has "remove $K8S_FILE" "$(cat "$SANDBOX/decide.calls")" "the card names the file too"
[ -f "$K8S_FILE" ] && pass "the cache file is left in place" || fail "the cache file is left in place" "it is gone"

echo "stale k8s JWT, portal valid, duploctl serves the stale token with a future stamp"
setjwtcache 3600 -1020 10800
STUB_TOKEN="$(jwt -1020)" run ok "$(date -u -r "$(( $(date -u +%s) + 10800 ))" +%Y-%m-%dT%H:%M:%SZ)" 2
assert_eq "3" "$RC" "exits 3"
assert_has "$K8S_FILE" "$OUT" "names the k8s cache file to remove"
assert_eq "1" "$CALLS" "files one card"

echo "k8s JWT in the future"
setjwtcache -60 3600 3600
STUB_TOKEN="$(jwt 3600)" run ok "2099-01-01T00:00:00Z" 2
assert_eq "0" "$RC" "exits 0"
assert_eq "0" "$CALLS" "files no card"

echo "k8s JWT in the future, stamp wrongly in the past, portal expired"
setjwtcache -60 3600 -3600
STUB_TOKEN="$(jwt 3600)" run ok "2020-01-01T00:00:00Z" 2
assert_eq "3" "$RC" "exits 3 (duploctl would not serve the cache and would open the login)"
[ ! -f "$SANDBOX/duplo.calls" ] && pass "duploctl never started" || fail "duploctl never started" "it ran"

echo "k8s JWT in the future, stamp wrongly in the past, portal valid"
setjwtcache 3600 3600 -3600
STUB_TOKEN="$(jwt 3600)" run ok "2099-01-01T00:00:00Z" 2
assert_eq "0" "$RC" "exits 0"
assert_eq "0" "$CALLS" "files no card"

echo "k8s cache with an expired JWT and no expirationTimestamp"
rm -f "$CACHE"/*
printf '{"status":{"token":"%s"}}\n' "$(jwt -60)" >"$K8S_FILE"
run ok "2099-01-01T00:00:00Z" 2
assert_eq "3" "$RC" "exits 3"
case "$OUT" in *"integer expression expected"*|*"integer expected"*) fail "no integer expression error" "$OUT" ;; *) pass "no integer expression error" ;; esac

echo "k8s cache with a valid JWT and no expirationTimestamp, portal expired"
rm -f "$CACHE"/*
printf '{"Version":"v1","DuploToken":"x","Expiration":"%s"}\n' "$(iso -60)" >"$CACHE/duplo.example,duplo-creds.json"
printf '{"status":{"token":"%s"}}\n' "$(jwt 3600)" >"$K8S_FILE"
run ok "2099-01-01T00:00:00Z" 2
assert_eq "3" "$RC" "exits 3 (duploctl treats a missing stamp as expired and would open the login)"
[ ! -f "$SANDBOX/duplo.calls" ] && pass "duploctl never started" || fail "duploctl never started" "it ran"

echo "non-JWT token keeps using the stamp"
setcache -60 -60
run ok "2099-01-01T00:00:00Z" 2
assert_eq "3" "$RC" "expired stamp: exits 3"
assert_has "Run in a terminal" "$OUT" "prints the login line"
case "$OUT" in *"keeps serving"*) fail "no stale note" "note printed" ;; *) pass "no stale note" ;; esac

echo "other failure"
setcache 3600 3600
run fail "" 2
assert_eq "2" "$RC" "exits 2"
assert_has "connection refused" "$OUT" "shows the error"
assert_eq "0" "$CALLS" "files no card"

echo "API rejects the credential"
setcache 3600 3600
for m in "reject:HTTP 401" "forbid:HTTP 403" "reject_text:401"; do
  run "${m%%:*}" "" 2
  assert_eq "3" "$RC" "exits 3 (${m%%:*})"
  assert_has "Run in a terminal" "$OUT" "prints the login line (${m%%:*})"
  assert_has "rejected the credential (${m#*:})" "$OUT" "names the rejection (${m%%:*})"
  assert_has "duplo-creds.json" "$OUT" "names the cache file (${m%%:*})"
  assert_eq "1" "$CALLS" "files one card (${m%%:*})"
done

echo "check: ready cache is cache-only and files no card"
setcache 3600 3600
run ok "2099-01-01T00:00:00Z" 2 check
assert_eq "0" "$RC" "exits 0"
assert_eq "0" "$DUPLO_CALLS" "duploctl never started"
assert_eq "0" "$CALLS" "files no card"
assert_eq "" "$(cat "$SANDBOX/decide.calls")" "does not call decide at all"
assert_has "cached Duplo credentials are valid" "$OUT" "prints the fixed ready line"
assert_not_has "duplo.example" "$OUT" "does not print the host"
assert_not_has "$CACHE" "$OUT" "does not print the cache path"

echo "check: expired or missing cache exits 3 with fixed diagnostics, no auth, no card"
setcache -60 -60
run ok "2099-01-01T00:00:00Z" 2 check
assert_eq "3" "$RC" "exits 3"
assert_eq "0" "$DUPLO_CALLS" "duploctl never started"
assert_eq "0" "$CALLS" "files no card"
assert_has "expired or missing" "$OUT" "says the cache is expired or missing"
assert_has "prod-kube-preflight login" "$OUT" "names the fixed login helper"
assert_not_has "duplo.example" "$OUT" "does not print the host"
assert_not_has "$CACHE" "$OUT" "does not print the cache path"
assert_not_has "k8s-creds.json" "$OUT" "does not print the cache file"

echo "check: stale k8s JWT is reported without the cache path, no auth, no card"
setjwtcache -60 -1020 10800
run ok "2099-01-01T00:00:00Z" 2 check
assert_eq "3" "$RC" "exits 3"
assert_eq "0" "$DUPLO_CALLS" "duploctl never started"
assert_eq "0" "$CALLS" "files no card"
assert_has "stale" "$OUT" "says the cached credential is stale"
assert_has "nothing was removed" "$OUT" "says the cache was not cleared"
assert_has "delete the stale k8s-creds.json in the Duplo cache dir" "$OUT" "gives the one action that breaks the loop"
assert_not_has "$K8S_FILE" "$OUT" "does not print the cache file"
assert_not_has "duplo.example" "$OUT" "does not print the host"
assert_not_has "$CACHE" "$OUT" "does not print the cache path"
[ -f "$K8S_FILE" ] && pass "the stale cache file is left in place" || fail "the stale cache file is left in place" "it is gone"

echo "check/login: unsupported exec shapes are refused without running auth"
for m in check login; do
  setcache 3600 3600
  STUB_KUBECTL_SHAPE=other run ok "2099-01-01T00:00:00Z" 2 "$m"
  assert_eq "2" "$RC" "$m unsupported exits 2"
  assert_eq "0" "$DUPLO_CALLS" "$m does not run duploctl"
  assert_eq "0" "$CALLS" "$m files no card"
  assert_has "documented shape" "$OUT" "$m reports the assumed shape"
done
STUB_KUBECTL_SHAPE=nointeractive run ok "2099-01-01T00:00:00Z" 2 login
assert_eq "2" "$RC" "login without --interactive exits 2"
assert_eq "0" "$DUPLO_CALLS" "login without --interactive does not run duploctl"
assert_has "documented shape" "$OUT" "login without --interactive reports the assumed shape"

echo "check/login: only the fixed prod01 context is accepted"
setcache 3600 3600
run ok "2099-01-01T00:00:00Z" 2 check prod01
assert_eq "0" "$RC" "check prod01 exits 0"
assert_eq "0" "$DUPLO_CALLS" "check prod01 does not run duploctl"
assert_eq "0" "$CALLS" "check prod01 files no card"
setcache -60 -60
STUB_TOKEN="$(jwt 3600)" STUB_WRITE_CACHE=1 run ok "2099-01-01T00:00:00Z" 2 login prod01
assert_eq "0" "$RC" "login prod01 exits 0"
assert_eq "1" "$DUPLO_CALLS" "login prod01 runs the configured auth command once"
assert_eq "0" "$CALLS" "login prod01 files no card"
run ok "2099-01-01T00:00:00Z" 2 check
assert_eq "0" "$RC" "check accepts the cache login verified"
assert_eq "0" "$DUPLO_CALLS" "that check does not run duploctl"

for m in check login; do
  setcache 3600 3600
  run ok "2099-01-01T00:00:00Z" 2 "$m" other
  assert_eq "2" "$RC" "$m other exits 2"
  assert_has "only accepts the fixed context prod01" "$OUT" "$m refuses another context"
  assert_eq "0" "$DUPLO_CALLS" "$m other does not run duploctl"
  assert_eq "0" "$CALLS" "$m other files no card"
done
run ok "2099-01-01T00:00:00Z" 2 check prod01 extra
assert_eq "2" "$RC" "check with extra arguments exits 2"
assert_eq "0" "$DUPLO_CALLS" "check with extra arguments does not run duploctl"

echo "login: failure is bounded, quiet, and leaves the cache alone"
setcache -60 -60
STUB_LEAK="TOPSECRET" run fail "" 2 login
assert_eq "2" "$RC" "exits 2"
assert_eq "1" "$DUPLO_CALLS" "runs the configured auth command once"
assert_eq "0" "$CALLS" "files no card"
assert_has "sign-in failed" "$OUT" "prints the fixed failure line"
assert_not_has "TOPSECRET" "$OUT" "does not print the token"
assert_not_has "duplo.example" "$OUT" "does not print the host"
assert_not_has "$CACHE" "$OUT" "does not print the cache path"
assert_not_has "connection refused" "$OUT" "does not echo the auth command's stderr"
[ -f "$K8S_FILE" ] && pass "the cache file is left in place" || fail "the cache file is left in place" "it is gone"

echo "login: success is bounded, quiet, and verifies the cache check will accept"
setcache -60 -60
STUB_TOKEN="$(jwt 3600)" STUB_LEAK="TOPSECRET" STUB_WRITE_CACHE=1 run ok "2099-01-01T00:00:00Z" 2 login
assert_eq "0" "$RC" "exits 0"
assert_eq "1" "$DUPLO_CALLS" "runs the configured auth command once"
assert_eq "0" "$CALLS" "files no card"
assert_eq "" "$(cat "$SANDBOX/decide.calls")" "does not call decide at all"
assert_has "sign-in completed" "$OUT" "prints the fixed success line"
assert_not_has "TOPSECRET" "$OUT" "does not print the token"
assert_not_has "duplo.example" "$OUT" "does not print the host"
assert_not_has "$CACHE" "$OUT" "does not print the cache path"
assert_not_has '"status"' "$OUT" "does not echo the ExecCredential"
[ -f "$K8S_FILE" ] && pass "the written cache file is present" || fail "the written cache file is present" "it is gone"
run ok "2099-01-01T00:00:00Z" 2 check
assert_eq "0" "$RC" "check accepts the cache the same run produced"

setcache -60 -60
STUB_TOKEN="$(jwt 60)" STUB_WRITE_CACHE=1 run ok "$(iso 60)" 2 login
assert_eq "0" "$RC" "a newly written near-expiry credential is ready"
run ok "2099-01-01T00:00:00Z" 2 check
assert_eq "0" "$RC" "check agrees on the near-expiry cache"

echo "login: fresh credential but a stale cache is not success"
setjwtcache -60 -1020 10800
STUB_TOKEN="$(jwt 3600)" run ok "2099-01-01T00:00:00Z" 2 login
assert_eq "3" "$RC" "exits 3"
assert_has "still stale" "$OUT" "says the cache is still stale"
assert_has "delete the stale k8s-creds.json" "$OUT" "gives the one action that breaks the loop"
assert_not_has "Duplo sign-in completed" "$OUT" "does not report success"
assert_not_has "$K8S_FILE" "$OUT" "does not print the cache file"
[ -f "$K8S_FILE" ] && pass "the stale cache file is left in place" || fail "the stale cache file is left in place" "it is gone"

echo "login: fresh credential but a cache check would still fail is not success"
setcache -60 -60
STUB_TOKEN="$(jwt 3600)" run ok "2099-01-01T00:00:00Z" 2 login
assert_eq "3" "$RC" "exits 3"
assert_has "local cache is still expired or missing" "$OUT" "says the cache is still unusable"
assert_not_has "Duplo sign-in completed" "$OUT" "does not report success"
assert_not_has "$CACHE" "$OUT" "does not print the cache path"

echo "login: no verifiable JWT expiry is not success"
setcache -60 -60
for tok in opaque-token "eyJhbGciOiJub25lIn0.!!!.sig" "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1In0.sig"; do
  STUB_TOKEN="$tok" run ok "2099-01-01T00:00:00Z" 2 login
  assert_eq "3" "$RC" "exits 3 (${tok%%.*})"
  assert_has "no verifiable JWT expiry" "$OUT" "says there is no verifiable expiry"
  assert_not_has "Duplo sign-in completed" "$OUT" "does not report success"
  assert_not_has "$CACHE" "$OUT" "does not print the cache path"
done

echo "login: an expired credential is not success"
setcache -60 -60
STUB_TOKEN="$(jwt -60)" run ok "2020-01-01T00:00:00Z" 2 login
assert_eq "3" "$RC" "exits 3"
assert_has "expired credential" "$OUT" "says the credential is expired"
assert_has "delete the stale k8s-creds.json" "$OUT" "gives the one action that breaks the loop"
assert_not_has "$K8S_FILE" "$OUT" "does not print the cache file"

echo "login: timeout kills the process group and reports no completion"
setcache -60 -60
LOGIN_LIMIT=2 run hang "" 2 login
assert_eq "3" "$RC" "exits 3"
assert_eq "1" "$DUPLO_CALLS" "runs the configured auth command once"
assert_eq "0" "$CALLS" "files no card"
assert_has "did not complete within 2s" "$OUT" "prints the fixed timeout line"
[ "$SECS" -le 6 ] && pass "within the bound (${SECS}s)" || fail "within the bound" "took ${SECS}s"
pid="$(cat "$SANDBOX/duplo.pid" 2>/dev/null)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then fail "hung login stub is killed" "pid $pid alive"; else pass "hung login stub is killed"; fi
spid="$(cat "$SANDBOX/sleep.pid" 2>/dev/null)"
if [ -n "$spid" ] && ! kill -0 "$spid" 2>/dev/null; then pass "no orphan: the login stub's child is dead"; else fail "no orphan" "child pid [$spid] alive or not recorded"; fi
[ -f "$K8S_FILE" ] && pass "the cache file is left in place" || fail "the cache file is left in place" "it is gone"

echo "login: cancellation kills auth and descendants, leaks nothing, leaves no temp output"
for sig in TERM INT; do
  setcache 3600 3600
  tmp="$SANDBOX/tmp-$sig"; mkdir -p "$tmp"
  cout="$SANDBOX/cancel-$sig.out"
  : >"$SANDBOX/decide.calls"; rm -f "$SANDBOX/duplo.pid" "$SANDBOX/duplo.calls" "$SANDBOX/sleep.pid"
  set -m
  STUB_DUPLO=hang STUB_LEAK=TOPSECRET STUB_EXP="" STUB_TOKEN=t \
    PROD_KUBE_PREFLIGHT_LIMIT=300 PROD_KUBE_PREFLIGHT_LOGIN_LIMIT=300 \
    DECIDE_BIN="$SANDBOX/decide" PROD_KUBE_PREFLIGHT_CACHE="$CACHE" TMPDIR="$tmp" \
    PATH="$SANDBOX:$PATH" bash "$SCRIPT" login >"$cout" 2>&1 </dev/null &
  hpid=$!
  set +m
  for i in $(seq 1 200); do [ -f "$SANDBOX/duplo.pid" ] && break; sleep 0.05; done
  dpid="$(cat "$SANDBOX/duplo.pid" 2>/dev/null)"
  spid="$(cat "$SANDBOX/sleep.pid" 2>/dev/null)"
  start=$SECONDS
  kill -"$sig" "$hpid" 2>/dev/null
  ( sleep 8; kill -9 "$hpid" 2>/dev/null ) & wd=$!
  wait "$hpid" 2>/dev/null; hrc=$?
  elapsed=$((SECONDS - start))
  kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
  [ "$elapsed" -le 5 ] && pass "login $sig cancellation exits promptly (${elapsed}s)" || fail "login $sig cancellation exits promptly" "took ${elapsed}s"
  [ "$hrc" -ne 0 ] && pass "login $sig cancellation is not success" || fail "login $sig cancellation is not success" "exit 0"
  if [ -n "$dpid" ] && kill -0 "$dpid" 2>/dev/null; then fail "login $sig kills the auth command" "pid $dpid alive"; else pass "login $sig kills the auth command"; fi
  if [ -n "$spid" ] && ! kill -0 "$spid" 2>/dev/null; then pass "login $sig kills the auth descendants"; else fail "login $sig kills the auth descendants" "pid [$spid] alive or not recorded"; fi
  assert_eq "0" "$(find "$tmp" -type f 2>/dev/null | wc -l | tr -d ' ')" "login $sig leaves no credential temp output"
  cout="$(cat "$cout")"
  assert_not_has "TOPSECRET" "$cout" "login $sig does not print the token"
  assert_not_has "duplo.example" "$cout" "login $sig does not print the host"
  assert_not_has "$CACHE" "$cout" "login $sig does not print the cache path"
  assert_not_has '"status"' "$cout" "login $sig does not echo the ExecCredential"
  [ -n "$dpid" ] && kill -9 "$dpid" 2>/dev/null
  [ -n "$spid" ] && kill -9 "$spid" 2>/dev/null
  rm -rf "$tmp"
done

echo "legacy explicit context still works"
setcache 3600 3600
run ok "2099-01-01T00:00:00Z" 2 prod01
assert_eq "0" "$RC" "exits 0"
assert_eq "0" "$CALLS" "files no card"

echo "kubectl missing"
OUT="$(PATH="/usr/bin:/bin" HOME="$SANDBOX/nohome" bash "$SCRIPT" 2>&1 </dev/null)"; RC=$?
assert_eq "2" "$RC" "exits 2"
assert_has "kubectl not found" "$OUT" "says kubectl not found"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

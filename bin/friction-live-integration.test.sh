#!/bin/bash
# Offline smoke test: real live pipeline, fake provider and wiki publication only.
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
box="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${box:?}"' EXIT
bin="$box/.local/bin"
mkdir -p "$bin" "$box/tmp"
for tool in jq python3; do ln -s "$(command -v "$tool")" "$bin/$tool"; done
cd "$box"
env -i HOME="$box" TMPDIR="$box/tmp" TZ=UTC PATH="$bin:/usr/bin:/bin" \
  /bin/bash -euo pipefail /dev/fd/3 "$src" </dev/null 3<<'TEST'
bin="$HOME/.local/bin"
wiki="$HOME/wiki/work/friction"
log="$HOME/.local/state/friction"
session="$HOME/.claude/projects/-demo/demo.jsonl"
mkdir -p "$wiki" "${session%/*}"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
git init -q "$HOME/wiki"
git -C "$HOME/wiki" config user.name 'Test'
git -C "$HOME/wiki" config user.email 'test@example.invalid'
git -C "$HOME/wiki" config core.hooksPath /dev/null
cp "$1/wiki-commit" "$bin/wiki-commit-real"

cat >"$bin/pi" <<'PI'
#!/bin/bash
set -eu
cd "${0%/*}"
echo call >>calls
cat >prompt
grep -Fq -- "$(<expected)" prompt
cat reply
PI
cat >"$bin/wiki-commit" <<'COMMIT'
#!/bin/bash
set -eu
echo "$*" >>"${0%/*}/commits"
exec "${0%/*}/wiki-commit-real" "$@"
COMMIT
chmod +x "$bin/pi" "$bin/wiki-commit"
for tool in pi wiki-commit; do [[ $(command -v "$tool") == "$bin/$tool" ]]; done
for tool in friction friction-mine coach-mine friction-ledger friction-classify friction-live; do
  cp "$1/$tool" "$bin/"
done
calls() { [[ $(wc -l <"$bin/calls") -eq $1 ]] || { echo "expected $1 Pi calls" >&2; exit 1; }; }
: >"$bin/calls"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
day=$(date -u +%F)
friction-live init
sleep 1 # second-resolution timestamps must follow activation
since=$(now)
mine() { friction-mine --date "$day" --live --since "$since"; }
failure() {
  ts=$(now)
  friction capture <<JSON
{"harness":"claude","session":"demo","call_id":"$1","tool":"Bash","ts":"$ts"}
JSON
  if [[ $1 == a ]]; then mine | jq -e '.pending_pointers | length == 1' >/dev/null; fi
  cat >>"$session" <<JSON
{"type":"assistant","sessionId":"demo","timestamp":"$ts","message":{"role":"assistant","content":[{"type":"tool_use","id":"$1","name":"Bash","input":{"command":"demo"}}]}}
{"type":"user","sessionId":"demo","timestamp":"$ts","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"$1","is_error":true,"content":"demo config missing"}]}}
JSON
}

failure a
friction-live tick
calls 0
[[ ! -e "$wiki/F-001.md" ]]
failure b
jq -se '[.[] | select(.kind=="capture").call_id] == ["a","b"]' "$log/$day.jsonl" >/dev/null
mine | jq -e '.pending_pointers == [] and (.groups | length == 1) and
  (.groups[0] | .count == 2 and (.event_ids | unique | length == 2))' >/dev/null
calls 0

echo F-001 >"$bin/expected"
echo 'not JSON' >"$bin/reply"
friction-live tick || : # tick exit status for a queued retry is unspecified
calls 1
grep -q '^class: *$' "$wiki/F-001.md"
echo '{"items":{"F-001":{"class":"env","diagnosis":"Demo config missing"}},"directions":[],"frustrations":[]}' >"$bin/reply"
friction-live tick
calls 2
grep -qx 'class: env' "$wiki/F-001.md"
friction-live summary "$day" | grep '^1 new · 0 recurring · 0 regressed$'

# A later transcript-only change must survive the earlier successful ingest.
quote='from now on always run the linter before committing'
cat >>"$session" <<JSON
{"type":"user","sessionId":"demo","uuid":"human","timestamp":"$(now)","message":{"role":"user","content":"$quote"}}
JSON
mine | jq -er '.user_signals | select(length == 1) | .[0].origin | strings | select(length > 0)' >"$bin/expected"
jq -n --arg origin "$(<"$bin/expected")" --arg quote "$quote" '{items:{},frustrations:[],directions:[
  {origin:$origin,quote:$quote,rule:$quote,scope:"global"}]}' >"$bin/reply"
friction-live tick
calls 3
friction-live summary "$day" | grep -F "D-001 — $quote"
grep -q -- '--by pi --session friction-live-' "$bin/commits"
jq -c 'select(.call_id=="b") | del(.kind)' "$log/$day.jsonl" >replay
friction capture <replay
friction-live tick # replay with an already ingested signal
calls 3
friction-live tick # idle
calls 3
[[ $(grep -c '^| D-' "$wiki/directions.md") == 1 ]]
grep -Fq "\"$quote\" (claude)" "$wiki/directions.md"
[[ $(grep -c '^| F-' "$wiki/ledger.md") == 1 ]]
[[ $(grep -c "^- $day (" "$wiki/F-001.md") == 1 ]]
grep -Fq -- "- $day (2×):" "$wiki/F-001.md"
echo 'ok - live capture, retry, late direction and idle tick'
TEST

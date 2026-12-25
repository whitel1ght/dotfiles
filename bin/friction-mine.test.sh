#!/bin/bash
# Tests for bin/friction-mine. Every source dir points into a sandbox, TZ is pinned
# to UTC+3 and the fixtures are written here, so nothing touches ~/.local/state,
# ~/wiki, ~/.claude or ~/.pi. The miner calls only jq, awk and bin/friction.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/friction-mine"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${SANDBOX:?}"' EXIT
export TZ=Etc/GMT-3 HOME="$SANDBOX"
D=2026-10-15
FR="$SANDBOX/friction" RD="$SANDBOX/run-day" DY="$SANDBOX/diary" PS="$SANDBOX/pi-sub" CP="$SANDBOX/claude" PI="$SANDBOX/pi" LEDGER="$SANDBOX/ledger.md"
mkdir -p "$FR" "$RD/done" "$DY" "$PS" "$CP/-proj" "$PI/--proj--"

export ZSH_HISTORY="$SANDBOX/none" COACH_SCAN_DIRS="$SANDBOX/none" FRICTION_WIKI="$SANDBOX/none"
mine() { FRICTION_DIR="$FR" RUN_DAY_DIR="$RD" DIARY_DIR="$DY" PI_SUB_STATE_DIR="$PS" CLAUDE_PROJECTS_DIR="$CP" PI_SESSIONS_DIR="$PI" "$SCRIPT" --ledger "$LEDGER" "$@" 2>"$SANDBOX/stderr"; }
grp() { jq -c --arg s "$1" '.groups[] | select(.sig == $s)' <<<"$OUT"; }
f() { jq -r "$2" <<<"$1"; }

# --- fixtures ---------------------------------------------------------------
# events: two equal after normalisation, one on another day
{ echo '{"ts":"2026-10-15T09:00:00+03:00","harness":"script","source":"changes-since","kind":"auth","key":"ECFX-1","msg":"Outlook not connected","sig":"changes-since:auth:outlook not connected"}'
  echo '{"ts":"2026-10-15T09:05:00+03:00","harness":"script","source":"changes-since","kind":"auth","key":"ECFX-2","msg":"Outlook not connected","sig":"changes-since:auth:outlook not connected"}'
  echo 'not json'
  echo '{"ts":"2026-10-15T09:06:00+03:00","harness":"script","source":"wait-for","kind":"service_down","key":"","msg":"gitlab down 3h","sig":"wait-for:service_down:gitlab down <n>h"}'; } >"$FR/$D.jsonl"
echo '{"ts":"2026-10-14T09:00:00+03:00","harness":"script","source":"old","kind":"other","key":"","msg":"yesterday","sig":"old:other:yesterday"}' >"$FR/2026-10-14.jsonl"

# run state: one item in the live file, one in done/, plus notes that must not become friction
cat >"$RD/$D.md" <<'EOT'
# run-day 2026-10-15
max_agents: 3
notes:
- merge request fetch failed with EOF, retried once
- reviewed the sidebar, all fine
- ecfx-9 | class=auto | agent=a1 | worktree=- | mr=- | retries=2 | needs_you=no | owner=main
- ecfx-10 | class=auto | agent=a2 | worktree=- | mr=- | retries=0 | needs_you=yes | owner=main
- ecfx-11 | class=auto | agent=a3 | worktree=- | mr=- | retries=0 | needs_you=no | owner=main
EOT
printf -- '- ecfx-12 | class=auto | retries=1 | needs_you=no | owner=main\n' >"$RD/done/$D.md"
printf -- '- ecfx-13 | class=auto | retries=5 | needs_you=no | owner=main\n' >"$RD/2026-10-14.md"

# diary
cat >"$DY/$D.md" <<'EOT'
# 2026-10-15
Outlook not connected. Google Calendar not connected.
- [!] ecfx-17418 pick up: Retry button · blocked: needs ECFX-17551 (backend classification)  [↗][ECFX-17418]
- [x] re-review dashboard!2232 · note: skipped by user, MR unchanged since my 10-10 review  [↗][ECFX-2648]
- [ ] check inbox (Slack unavailable) later
- [x] all good
<!-- friction:start -->
## Friction

- F-004 — Jira not connected (redis unavailable) → /fix-friction F-004
<!-- friction:end -->
EOT
printf 'Outlook not connected.\n' >"$DY/2026-10-14.md"

# pi-sub: started on the 15th (local), UTC 21:30 on the 14th is 00:30 local on the 15th
mkagent() { mkdir -p "$PS/$1"; echo "{\"id\":\"$1\",\"started_at\":\"$2\"}" >"$PS/$1/meta.json"; }
mkagent a-timeout 2026-10-15T07:00:00.000Z; echo '{"code":null,"signal":"SIGTERM","ended_at":"2026-10-15T08:00:00.000Z","how":"failed","by":"timeout"}' >"$PS/a-timeout/exit.json"
mkagent a-failed 2026-10-14T21:30:00.000Z; echo '{"code":1,"signal":null,"ended_at":"2026-10-15T08:00:00.000Z","how":"failed","error":"spawn pi ENOENT"}' >"$PS/a-failed/exit.json"
mkagent a-done 2026-10-15T07:00:00.000Z; echo '{"code":0,"signal":null,"ended_at":"2026-10-15T08:00:00.000Z","how":"done"}' >"$PS/a-done/exit.json"
mkagent a-old 2026-10-14T07:00:00.000Z; echo '{"code":1,"signal":null,"ended_at":"2026-10-14T08:00:00.000Z","how":"failed","error":"too old"}' >"$PS/a-old/exit.json"
mkagent a-retry 2026-10-15T07:00:00.000Z
printf '%s\n' '{"type":"agent_start"}' '{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"Connection error."}' >"$PS/a-retry/events.jsonl"

# Claude transcript
cl() { jq -cn --arg ts "$1" --arg cwd "$2" --argjson m "$3" --arg t "$4" '{type:$t, timestamp:$ts, cwd:$cwd, message:$m}'; }
tu() { cl "$1" "${4:-/w/ECFX-77}" "{\"role\":\"assistant\",\"content\":[{\"type\":\"tool_use\",\"id\":\"$2\",\"name\":\"Bash\",\"input\":{\"command\":\"$3\"}}]}" assistant; }
tr_() { cl "$1" "${4:-/w/ECFX-77}" "{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"$2\",\"is_error\":true,\"content\":\"$3\"}]}" user; }
meta() { cl "$1" /w/ECFX-77 "$(jq -cn --arg c "$2" '{role:"user",content:$c}')" user | jq -c '. + {isMeta:true}'; }
aq() { cl "$1" /w/ECFX-77 "$(jq -cn --arg c "$2" '{role:"assistant",content:[{type:"text",text:$c}]}')" assistant; }
us() { cl "$1" /w/ECFX-77 "$(jq -cn --arg c "$2" '{role:"user",content:$c}')" user; }
{ for i in 1 2 3; do tu "2026-10-15T07:0$i:00.000Z" "t$i" "glab mr view 12"; tr_ "2026-10-15T07:0$i:30.000Z" "t$i" "Exit code 2\nerror in step $i"; done
  for i in 1 2 3; do tu "2026-10-15T07:2$i:00.000Z" "n$i" "make build"; tr_ "2026-10-15T07:2$i:30.000Z" "n$i" "Exit code 1\nerror in step $i"; done
  tu 2026-10-15T07:24:00.000Z e1 "cd /w && FOO=1 ~/projects/dotfiles/bin/end-day --dry-run | tee out"; tr_ 2026-10-15T07:24:30.000Z e1 "Exit code 128\nfatal"
  tu 2026-10-15T07:25:00.000Z e2 "npm run dev -- --glab"; tr_ 2026-10-15T07:25:30.000Z e2 "Exit code 1\nboom"
  tr_ 2026-10-15T07:26:00.000Z nocmd "Exit code 1\nunknown command"
  tu 2026-10-15T07:27:00.000Z c1 "glab api projects/1/notes; echo =====; rg -l x notes"; tr_ 2026-10-15T07:27:30.000Z c1 "Exit code 1\n"
  tu 2026-10-15T07:28:00.000Z c2 "cat state.md\necho =====\nend-day entries 2026-10-15 ecfx | rg x"; tr_ 2026-10-15T07:28:30.000Z c2 "Exit code 1\n"
  tu 2026-10-15T07:29:00.000Z c3 "secret X >/dev/null && ls ~/x || true"; tr_ 2026-10-15T07:29:30.000Z c3 "Exit code 1\n"
  tu 2026-10-15T07:30:00.000Z s1 "glab mr view 77;\n"; tr_ 2026-10-15T07:30:30.000Z s1 "Exit code 1\n"
  tu 2026-10-15T07:08:00.000Z q1 "rg -ln 'start-day collect|bin/start-day|START_DAY_TRIAGE' bin/*.test.sh claude/tests 2>/dev/null" /w/ECFX-81; tr_ 2026-10-15T07:08:30.000Z q1 "Exit code 2" /w/ECFX-81
  tu 2026-10-15T07:08:40.000Z q2 "glab api x | jq -r '.[] | \\\"\\\\(.a); \\\\(.b)\\\"'" /w/ECFX-82; tr_ 2026-10-15T07:08:45.000Z q2 "Exit code 1" /w/ECFX-82
  tu 2026-10-15T07:08:50.000Z q3 "echo \\\"it's\\\" | glab mr note 1 -F - --x \\\"won't\\\"" /w/ECFX-83; tr_ 2026-10-15T07:08:55.000Z q3 "Exit code 1" /w/ECFX-83
  tu 2026-10-15T07:09:00.000Z q4 "glab mr note 1 -m \\\"it's ok\\\" && rg \\\"don't\\\" x" /w/ECFX-84; tr_ 2026-10-15T07:09:05.000Z q4 "Exit code 1" /w/ECFX-84
  tu 2026-10-15T07:09:10.000Z q5 "glab mr note 1 -m \\\"a \\\\\\\" b\\\" && rg \\\"x\\\" y" /w/ECFX-85; tr_ 2026-10-15T07:09:15.000Z q5 "Exit code 1" /w/ECFX-85
  tu 2026-10-15T07:31:00.000Z s2 "cd \\\"my dir\\\" && glab mr view 78"; tr_ 2026-10-15T07:31:30.000Z s2 "Exit code 1\n"
  tu 2026-10-15T07:10:00.000Z t4 "git push"; tr_ 2026-10-15T07:10:10.000Z t4 "The user doesn't want to proceed with this tool use. The tool use was rejected"
  tu 2026-10-15T07:12:00.000Z d1 "git reset --hard"; tr_ 2026-10-15T07:12:10.000Z d1 "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Git Destructive]. If you have other tasks that don't depend on this action, continue working on those."
  tu 2026-10-15T07:13:00.000Z d2 "rm -rf build"; tr_ 2026-10-15T07:13:10.000Z d2 "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Irreversible Local Destruction]. If you have other tasks that don't depend on this action, continue working on those."
  tu 2026-10-15T07:14:00.000Z d3 "glab mr note 5"; tr_ 2026-10-15T07:14:10.000Z d3 "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [External System Writes]. If you have other tasks that don't depend on this action, continue working on those."
  tu 2026-10-15T07:15:00.000Z d4 "make deploy"; tr_ 2026-10-15T07:15:10.000Z d4 "Permission for this action was denied by the Claude Code auto mode classifier. Reason: The server-side auto mode classifier judged this action dangerous (it gave no explanation). If you have other tasks that don't depend on this action, continue working on those."
  tu 2026-10-15T07:16:00.000Z d5 "rm -rf /tmp/x/*"; tr_ 2026-10-15T07:16:10.000Z d5 "Permission for this command was denied by a built-in Claude Code safety check, not by the user. The check stops removals that can delete far more than intended."
  tu 2026-10-15T07:11:00.000Z t5 "ls"; tr_ 2026-10-15T07:11:10.000Z t5 "ls: nope"
  us 2026-10-15T07:12:00.000Z "[Request interrupted by user]"
  us 2026-10-15T07:13:00.000Z "no, that's not what I asked"
  us 2026-10-15T07:14:00.000Z "please add a test"
  us 2026-10-15T07:14:10.000Z "looks good, I want to make sure though that again is fine"
  us 2026-10-15T07:14:20.000Z "no, its fine"
  us 2026-10-15T07:14:30.000Z "okay, now do not stop the build again"
  aq 2026-10-15T07:14:40.000Z "Shall I continue with the migration?"
  us 2026-10-15T07:14:50.000Z "no, go ahead please"
  aq 2026-10-15T07:14:55.000Z "Which file do you mean?"
  us 2026-10-15T07:14:58.000Z "don't touch the config file, only the tests please, wrong one entirely"
  us 2026-10-15T07:15:00.000Z "<system-reminder>don't do this again</system-reminder>"
  aq 2026-10-15T07:30:00.000Z "Linter pass finished."
  us 2026-10-15T07:30:10.000Z "from now on always run the linter before committing"
  us 2026-10-15T07:31:00.000Z "why did you do that again?!"
  us 2026-10-15T07:32:00.000Z "THIS IS BROKEN fix it"
  us 2026-10-15T07:33:00.000Z "[Request interrupted by user]"
  us 2026-10-15T07:33:10.000Z "ok try the other approach instead"
  us 2026-10-15T07:34:00.000Z "and one more plain thing"
  us 2026-10-15T07:35:00.000Z "<command-name>/foo</command-name> always never must"
  us 2026-10-15T07:35:10.000Z "The daily plugin sent a message: [daily-event] always never"
  meta 2026-10-15T07:35:20.000Z "Caveat: you must always remember this"
  tr_ 2026-10-15T07:35:30.000Z t5 "you must always never again"
  tu 2026-10-14T07:00:00.000Z t6 "yesterday"; tr_ 2026-10-14T07:00:10.000Z t6 "old failure"
  us 2026-10-14T07:01:00.000Z "no, wrong, stop"; } >"$CP/-proj/s1.jsonl"

# pi transcript
pm() { jq -cn --arg ts "$1" --argjson m "$2" '{type:"message", timestamp:$ts, message:$m}'; }
{ echo '{"type":"session","version":3,"id":"p1","timestamp":"2026-10-15T07:00:00.000Z","cwd":"/w/ECFX-88"}'
  pm 2026-10-15T07:01:00.000Z '{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"npm test"}}]}'
  pm 2026-10-15T07:01:10.000Z '{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"1 failing"}]}'
  pm 2026-10-15T07:02:00.000Z '{"role":"assistant","stopReason":"error","errorMessage":"Our servers are currently overloaded.","content":[]}'
  pm 2026-10-15T07:03:00.000Z '{"role":"user","content":[{"type":"text","text":"why did you edit that file again?"}]}'
  pm 2026-10-15T07:03:30.000Z '{"role":"user","content":[{"type":"text","text":"okay, new important rule for reviews that should be applied"}]}'
  pm 2026-10-14T07:03:00.000Z '{"role":"user","content":[{"type":"text","text":"stop, wrong"}]}'; } >"$PI/--proj--/2026-10-15T07-00-00-000Z_p1.jsonl"

cat >"$LEDGER" <<'EOT'
# Friction ledger

| id | signature | class | first | last | days | status | fix |
|---|---|---|---|---|---|---|---|
| F-001 | changes-since:auth:outlook not connected | env | 2026-10-06 | 2026-10-14 | 5 | proposed | |
| F-002 | wait-for:service_down:gitlab down <n>h | env | 2026-10-06 | 2026-10-14 | 5 | fixed | abc1234 |
| F-003 | diary:auth:outlook not connected | env | 2026-10-06 | 2026-10-14 | 5 | open | |
EOT

OUT=$(mine --date $D); rc=$?
echo "friction-mine — shape"
assert_eq "0" "$rc" "exit 0"
assert_eq "$D" "$(f "$OUT" .date)" "date echoed"
assert_eq "yes" "$(jq -e '.groups | all(has("sig","source","kind","count","keys","confidence","samples","evidence","known","ledger_status"))' <<<"$OUT" >/dev/null && echo yes || echo no)" "every group has the §3 fields"
assert_eq "yes" "$(jq -e '.groups | . == sort_by([-.count, .sig])' <<<"$OUT" >/dev/null && echo yes || echo no)" "groups sorted biggest first"

echo "friction-mine — events file"
g=$(grp "changes-since:auth:outlook not connected")
assert_eq "2" "$(f "$g" .count)" "two events with one sig make one group of 2"
assert_eq '["ECFX-1","ECFX-2"]' "$(f "$g" '.keys|tostring')" "keys collected"
assert_eq "high" "$(f "$g" .confidence)" "high confidence"
assert_eq "$FR/$D.jsonl:1" "$(f "$g" '.evidence[0]')" "evidence is path:line"
assert_eq "" "$(grp 'old:other:yesterday')" "another day's events are left out"
assert_eq "service_down" "$(f "$(grp 'wait-for:service_down:gitlab down <n>h')" .kind)" "malformed line skipped, next event read"

echo "friction-mine — run state"
g=$(grp "run-state:retry:item retried: retries=<n>")
assert_eq "retry|2" "$(f "$g" '[.kind,.count]|join("|")')" "retries>0 from the live and done/ files, retries=0 ignored"
assert_eq '["ECFX-12","ECFX-9"]' "$(f "$g" '.keys|tostring')" "keys upper-cased"
g=$(grp "run-state:blocked:item needs you: class=auto")
assert_eq "blocked|ECFX-10" "$(f "$g" '[.kind,.keys[0]]|join("|")')" "needs_you=yes -> blocked"
assert_eq "" "$(jq -r '.groups[]|select(.sig|test("fetch failed|sidebar"))' <<<"$OUT")" "notes: lines are not friction"
assert_eq "" "$(jq -r '.groups[]|select(.evidence[0]|test("2026-10-14.md"))' <<<"$OUT")" "other days' run state ignored"

echo "friction-mine — diary"
assert_eq "" "$(grp 'diary:auth:jira not connected')$(grp 'diary:service_down:(redis unavailable)')" "the end-day friction block is not mined"
g=$(grp "diary:blocked:needs <key> (backend classification)")
assert_eq "blocked|ECFX-17418" "$(f "$g" '[.kind,.keys[0]]|join("|")')" "[!] ... · blocked: reason"
g=$(grp "diary:other:skipped by user, mr unchanged since my <n>-<n> review")
assert_eq "other|ECFX-2648" "$(f "$g" '[.kind,.keys[0]]|join("|")')" "note: skipped by user"
assert_eq "service_down" "$(f "$(grp 'diary:service_down:(slack unavailable)')" .kind)" "(… unavailable)"
assert_eq "auth" "$(f "$(grp 'diary:auth:google calendar not connected')" .kind)" "not connected, sentence by sentence"
assert_eq "1" "$(f "$(grp 'diary:auth:outlook not connected')" .count)" "yesterday's diary is not read"

echo "friction-mine — diary, new-format day (agent file)"
mkdir -p "$DY/.agent"
cat >"$DY/.agent/$D.md" <<'EOT'
# agent notes 2026-10-15
## ecfx-17482
- mr: dashboard!2289 https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2289
- 09:12 progress: pushed at 811e370a3
- 10:20 blocked: waiting on ECFX-17999 (schema change)
## p3
- 10:05 note: replied to Levi in Slack
- 10:30 note: skipped by user, comment already answered
EOT
OUT=$(mine --date $D)
g=$(grp "diary:blocked:waiting on <key> (schema change)")
assert_eq "blocked|ECFX-17482" "$(f "$g" '[.kind,.keys[0]]|join("|")')" "agent file: blocked entry, key from the section, upper-cased"
assert_eq "1" "$(f "$g" .count)" "agent file: exactly one blocked record"
g=$(grp "diary:other:skipped by user, comment already answered")
assert_eq "other|P3" "$(f "$g" '[.kind,.keys[0]]|join("|")')" "agent file: note: skipped by user (prefix match) is other"
assert_eq "" "$(jq -r '.groups[]|select(.sig|test("replied to Levi|pushed at"))' <<<"$OUT")" "agent file: other notes and progress are not friction"
rm -rf "$DY/.agent"
OUT=$(mine --date $D)

echo "friction-mine — pi-sub"
assert_eq "timeout" "$(f "$(grp 'pi-sub:timeout:agent timed out')" .kind)" "exit by=timeout -> timeout"
assert_eq "tool_error" "$(f "$(grp 'pi-sub:tool_error:agent failed: spawn pi enoent')" .kind)" "failed -> tool_error (UTC 21:30 the day before is local the 15th)"
assert_eq "" "$(jq -r '.groups[]|select(.sig|test("too old"))' <<<"$OUT")" "agent started the day before is left out"
assert_eq "2" "$(jq '[.groups[]|select(.source=="pi-sub" and .kind!="retry")]|length' <<<"$OUT")" "how=done is not friction: only the timeout and the failure are groups"
assert_eq "retry" "$(f "$(grp 'pi-sub:retry:auto retry: connection error.')" .kind)" "events.jsonl auto_retry_start -> retry"

echo "friction-mine — Claude transcripts"
g=$(grp "claude:tool_error:bash: exit code <n>")
assert_eq "tool_error|8|ECFX-77" "$(f "$g" '[.kind,.count,.keys[0]]|join("|")')" "bare Exit code from our tools grouped (glab x3, end-day by path in a pipeline, glab with a trailing ;, glab after a quoted cd, glab with a ; inside a quoted jq arg, glab after an echo with an apostrophe in double quotes); key from the cwd"
for q in "1 dropped" "2 counted" "3 counted" "4 dropped" "5 dropped"; do
  set -- $q
  case $2 in counted) want=true ;; *) want=false ;; esac
  assert_eq "$want" "$(f "$g" "[.keys[]|select(. == \"ECFX-8$1\")]|length > 0")" "quote fixture q$1 (own cwd ECFX-8$1) is $2"
done
assert_eq "retry" "$(f "$(grp 'claude:retry:repeated failing command x<n>: bash glab mr view <n>')" .kind)" "same failing command 3 times -> retry"
assert_eq "" "$(jq -r '.groups[]|select(.sig|test("make build|npm run dev|unknown command"))' <<<"$OUT")" "bare Exit code from other commands, or with no command found, is dropped (no group, no retry)"
assert_eq "8" "$(f "$g" .count)" "bare Exit code from a compound command (; newline && ||) with one of our tools in it is dropped, also past an apostrophe inside double quotes (glab -m \"it's ok\" && rg \"don't\"; glab -m \"a \\\" b\" && rg); a leading cd DIR && (quoted too), a trailing ; or newline, and a ; inside quotes are not a second statement"
assert_eq "denied|2" "$(f "$(grp 'claude:denied:bash denied: destructive git or rm')" '[.kind,.count]|join("|")')" "Git Destructive and Irreversible Local Destruction denials share one group"
assert_eq "denied" "$(f "$(grp 'claude:denied:bash denied: external system writes')" .kind)" "classifier tag becomes the reason, lowercased"
assert_eq "denied" "$(f "$(grp 'claude:denied:bash denied: unexplained')" .kind)" "classifier block with no explanation"
assert_eq "denied" "$(f "$(grp 'claude:denied:bash denied: safety check')" .kind)" "built-in safety check denial"
assert_eq "denied" "$(f "$(grp 'claude:denied:bash denied: by user')" .kind)" "permission denial by the user"
assert_eq "interrupt" "$(f "$(grp 'claude:interrupt:[request interrupted by user]')" .kind)" "interrupt"
g=$(grp "claude:correction:no, that's not what i asked")
assert_eq "correction|low" "$(f "$g" '[.kind,.confidence]|join("|")')" "correction wording -> correction, confidence low"
assert_eq "3" "$(jq '[.groups[]|select(.source=="claude" and .kind=="correction")]|length' <<<"$OUT")" "only prompts that open with a correction word count (5+ words; short ones after an assistant question do not)"
assert_eq "" "$(jq -r '.groups[]|select(.sig|test("looks good|its fine|stop the build|go ahead"))' <<<"$OUT")" "excluded: correction word mid-text, too short, 'again' anywhere, short reply to a question"
assert_eq "1" "$(jq '[.groups[]|select(.sig|test("^claude:correction:don.t touch"))]|length' <<<"$OUT")" "a long correction right after an assistant question still counts"
assert_eq "" "$(jq -r '.groups[]|select(.sig|test("old failure|yesterday"))' <<<"$OUT")" "yesterday's entries left out"
assert_eq "1" "$(jq '[.groups[]|select(.sig|test("ls: nope"))]|length' <<<"$OUT")" "a single failure stays a tool_error, no retry group"

echo "friction-mine — user_signals"
sg() { jq -c --arg t "$1" '.user_signals[] | select(.text == $t)' <<<"$OUT"; }
OUT=$(mine --date $D)
g=$(sg "from now on always run the linter before committing")
assert_eq "claude|from now on,always" "$(f "$g" '[.harness,(.markers|join(","))]|join("|")')" "direction markers"
assert_eq "Linter pass finished." "$(f "$g" .prev_assistant)" "prev_assistant is the preceding assistant text"
assert_eq "ECFX-77|/w/ECFX-77" "$(f "$g" '[.key,.cwd]|join("|")')" "key and cwd carried"
assert_eq "s1" "$(f "$g" .session)" "session from the transcript name"
assert_eq "2026-10-15T07:30:10.000Z" "$(f "$g" .ts)" "ts of the entry"
g=$(sg "why did you do that again?!")
assert_eq "again,why did,?!,correction" "$(f "$g" '.markers|join(",")')" "frustration markers, correction included"
assert_eq "caps" "$(f "$(sg 'THIS IS BROKEN fix it')" '.markers|join(",")')" "ALL-CAPS word of 4+ letters"
assert_eq "after_interrupt" "$(f "$(sg 'ok try the other approach instead')" '.markers|join(",")')" "a prompt right after an interrupt"
assert_eq "0" "$(jq '[.user_signals[]|select(.text=="and one more plain thing")]|length' <<<"$OUT")" "the next prompt is not after an interrupt, and has no marker"
assert_eq "0" "$(jq '[.user_signals[]|select(.text|test("^<|daily plugin|Caveat|^\\[Request|you must always never again|yesterday"))]|length' <<<"$OUT")" "injected, command-expansion, meta, interrupt marker and tool-result messages are skipped"
assert_eq "yes" "$(jq -e '[.user_signals[]|select(.harness=="pi")]|length >= 1' <<<"$OUT" >/dev/null && echo yes || echo no)" "pi prompts are candidates too"
assert_eq "yes" "$(jq -e '[.user_signals[]|.ts[0:10]]|unique == ["2026-10-15"]' <<<"$OUT" >/dev/null && echo yes || echo no)" "only the day's prompts"
for i in $(seq 1 45); do us "2026-10-15T08:$(printf %02d $((i % 60))):00.000Z" "always remember rule number $i" ; done >>"$CP/-proj/s2.jsonl"
OUT=$(mine --date $D)
assert_eq "40" "$(jq '.user_signals|length' <<<"$OUT")" "capped at 40 a day"
assert_eq "4" "$(jq '.user_signals[0].markers|length' <<<"$OUT")" "the most-marked kept first"
rm "$CP/-proj/s2.jsonl"; OUT=$(mine --date $D)

echo "friction-mine — state per file"
mkdir -p "$SANDBOX/cp2/-proj"
for n in a b; do
  { us 2026-10-15T08:00:00.000Z "plain opener $n"; aq 2026-10-15T08:01:00.000Z "tail $n"; us 2026-10-15T08:02:00.000Z "[Request interrupted by user]"; } >"$SANDBOX/cp2/-proj/$n.jsonl"
done
OUTS=$(CLAUDE_PROJECTS_DIR="$SANDBOX/cp2" FRICTION_DIR="$SANDBOX/none" RUN_DAY_DIR="$SANDBOX/none" DIARY_DIR="$SANDBOX/none" PI_SUB_STATE_DIR="$SANDBOX/none" PI_SESSIONS_DIR="$SANDBOX/none" "$SCRIPT" --ledger "$LEDGER" --date $D)
assert_eq "0" "$(jq '[.user_signals[]|select(.text|startswith("plain opener"))]|length' <<<"$OUTS")" "an interrupt ending one file does not mark the first prompt of the next file in the batch"

echo "friction-mine — pi transcripts"
assert_eq "tool_error|ECFX-88" "$(f "$(grp 'pi:tool_error:bash: <n> failing')" '[.kind,.keys[0]]|join("|")')" "isError toolResult -> tool_error, key from the session cwd"
assert_eq "service_down" "$(f "$(grp 'pi:service_down:our servers are currently overloaded.')" .kind)" "assistant errorMessage classified"
assert_eq "correction|low" "$(f "$(grp 'pi:correction:why did you edit that file again?')" '[.kind,.confidence]|join("|")')" "correction heuristic on pi prompts"
assert_eq "0" "$(jq '[.groups[]|select(.sig|test("stop, wrong|new important rule"))]|length' <<<"$OUT")" "yesterday's pi prompt and a mid-text match are left out"

echo "friction-mine — pi Bash diagnostics"
mkdir -p "$SANDBOX/pi-errors/p"
{ echo '{"type":"session","cwd":"/w/ECFX-99"}'
  pm 2026-10-15T10:00:00Z '{"role":"assistant","content":[{"type":"toolCall","id":"a","name":"bash","arguments":{"command":"echo private-command"}},{"type":"toolCall","id":"b","name":"bash","arguments":{"command":"other"}},{"type":"toolCall","id":"c","name":"bash","arguments":{"command":"third"}},{"type":"toolCall","id":"d","name":"read","arguments":{"path":"file"}}]}'
  pm 2026-10-15T10:00:01Z '{"role":"toolResult","toolCallId":"a","isError":true,"content":[{"type":"text","text":"file-one\nfile-two\nfatal: permission denied token=sample-secret\n\nCommand exited with code 2"}]}'
  pm 2026-10-15T10:00:02Z '{"role":"toolResult","toolCallId":"b","isError":true,"content":[{"type":"text","text":"listing\nerror: No such file or directory /private/sample-secret\nCommand exited with code 2"}]}'
  pm 2026-10-15T10:00:03Z '{"role":"toolResult","toolCallId":"c","isError":true,"content":[{"type":"text","text":"listing\nCommand exited with code 2"}]}'
  pm 2026-10-15T10:00:04Z '{"role":"toolResult","toolCallId":"d","isError":true,"content":[{"type":"text","text":"read failure\nmore"}]}'
  pm 2026-10-15T10:00:05Z '{"role":"toolResult","toolCallId":"a","isError":false,"content":[{"type":"text","text":"fatal: permission denied"}]}'
  pm 2026-10-15T10:00:06Z '{"role":"toolResult","toolCallId":"b","isError":true,"content":[{"type":"text","text":"stdout\nerror: permission denied password=sample-secret\nExit code 9"}]}'
  pm 2026-10-15T10:00:07Z '{"role":"toolResult","toolCallId":"c","isError":true,"content":[{"type":"text","text":"error: unknown sample-secret"}]}'
} >"$SANDBOX/pi-errors/p/test.jsonl"
OUTE=$(PI_SESSIONS_DIR="$SANDBOX/pi-errors" FRICTION_DIR="$SANDBOX/none" RUN_DAY_DIR="$SANDBOX/none" DIARY_DIR="$SANDBOX/none" PI_SUB_STATE_DIR="$SANDBOX/none" CLAUDE_PROJECTS_DIR="$SANDBOX/none" "$SCRIPT" --ledger "$LEDGER" --date "$D" 2>"$SANDBOX/stderr")
assert_eq "1" "$(jq '[.groups[]|select(.samples[0]=="bash: permission denied (exit code 2)" and .count==2 and (.evidence[0]|endswith(":3")))]|length' <<<"$OUTE")" "diagnostic after stdout retains exit and evidence"
assert_eq "1" "$(jq '[.groups[]|select(.samples[0]=="bash: no such file or directory (exit code 2)")]|length' <<<"$OUTE")" "different failures with same exit remain separate"
assert_eq "1" "$(jq '[.groups[]|select(.samples[0]=="bash: command failed (exit code 2)")]|length' <<<"$OUTE")" "listing with exit only uses conservative fallback"
assert_eq "1" "$(jq '[.groups[]|select(.samples[0]=="read: read failure")]|length' <<<"$OUTE")" "non-Bash unchanged"
assert_eq "false" "$(jq '[.groups[]|.samples[],.sig]|join(" ")|test("sample-secret|private-command|file-one|listing")' <<<"$OUTE")" "diagnostics exclude secrets commands and listing"
assert_eq "1" "$(jq '[.groups[]|select(.samples|index("bash: command failed"))]|length' <<<"$OUTE")" "unknown error without exit uses conservative fallback"
assert_eq "5" "$(jq '[.groups[]|select(.kind=="tool_error")]|length' <<<"$OUTE")" "success is not recorded and same diagnostic groups across exit codes"
assert_eq "true" "$(jq '[.groups[].samples[]|length <= 200]|all' <<<"$OUTE")" "samples are bounded"

echo "friction-mine — pi Bash grouping and privacy"
berr() {
  jq -cn --arg cmd "$1" --arg msg "$2" '
    ({role:"assistant",content:[{type:"toolCall",id:"call",name:"bash",arguments:{command:$cmd}}]},
     {role:"toolResult",toolCallId:"call",isError:true,content:[{type:"text",text:$msg}]})
    | {type:"message",timestamp:"2026-10-15T10:01:00Z",message:.}'
}
{
  berr 'git status' $'docs: timeout options\npermission denied examples\nCommand exited with code 1'
  berr 'rg private-command' $'timeout: 30\nCommand exited with code 1'
  berr 'rg other' $'Command exited with code 2'
  for cmd in 'git status | rg x' 'git status && other' 'git status; other' 'git $(other)' '/private-command' ; do
    berr "$cmd" 'Exit code 1'
  done
  berr other $'Command timed out after 30 seconds'
  berr other2 $'Blocked: sample-secret'
  berr other3 $'Traceback (most recent call last):\n  sample-secret\nValueError: sample-secret\nExit code 1'
  berr other4 $'jq: error (at <stdin>:1): Cannot index string with string "sample-secret"\nExit code 5'
  berr other5 $'/bin/bash: line 1: unexpected EOF while looking for matching quote\nExit code 2'
  berr other6 $'123456789012345 failing\nExit code 123456789012345'
  berr other7 $'zsh:1: command not found: sample-secret\nExit code 127'
  berr other8 $'ls: sample-secret: Not a directory\nExit code 1'
  berr other9 $'curl: (7) Failed to connect to sample-secret: Connection refused\nExit code 7'
  berr other10 $'error: syntax error near sample-secret\nnotes: timeout\n0 failing\nExit code 2'
  for i in 1 2 3; do berr 'git private-command' 'Exit code 3'; done
} >"$SANDBOX/pi-errors/p/test.jsonl"
OUTE=$(PI="$SANDBOX/pi-errors" mine --date "$D" | jq '[.groups[]|select(.source=="pi")]')
assert_eq '2' "$(jq '[.[]|select(.sig=="pi:tool_error:bash: rg failed (exit code <n>)")|.samples[]]|length' <<<"$OUTE")" 'family separates generic failures but normalization keeps both codes as samples'
assert_eq '4' "$(jq '.[]|select(.sig=="pi:tool_error:bash: git failed (exit code <n>)")|.count' <<<"$OUTE")" 'stdout mentions are not diagnostics'
assert_eq '5' "$(jq '.[]|select(.sig=="pi:tool_error:bash: command failed (exit code <n>)")|.count' <<<"$OUTE")" 'no tool attribution for compound or unknown commands'
assert_eq '1' "$(jq '[.[]|select(.samples==["bash: command failed"])]|length' <<<"$OUTE")" 'oversized numeric patterns do not become evidence'
for diag in 'timed out' blocked 'python traceback' 'jq index error' 'unexpected eof' 'command not found' 'not a directory' 'connection refused' 'syntax error'; do
  assert_eq '1' "$(jq --arg d "bash: $diag" '[.[]|select(.kind=="tool_error" and (.samples[0]|split(" (exit")[0]==$d))]|length' <<<"$OUTE")" "safe diagnostic: $diag"
done
assert_eq '1' "$(jq '[.[]|select(.kind=="retry")]|length' <<<"$OUTE")" 'retries still counted by command'
assert_eq false "$(jq 'tostring|test("private-command|sample-secret|123456")' <<<"$OUTE")" 'no command, secret or oversized numeric capture in errors or retries'

echo "friction-mine — recovery"
rec_mine() { PI_SESSIONS_DIR="$1" FRICTION_DIR="$SANDBOX/none" RUN_DAY_DIR="$SANDBOX/none" DIARY_DIR="$SANDBOX/none" PI_SUB_STATE_DIR="${2:-$SANDBOX/none}" CLAUDE_PROJECTS_DIR="$SANDBOX/none" "$SCRIPT" --ledger "$LEDGER" --date "$D" 2>"$SANDBOX/stderr"; }
mkdir -p "$SANDBOX/pi-rec/p"
{ echo '{"type":"session","cwd":"/w/ECFX-50"}'
  pm 2026-10-15T10:00:00Z '{"role":"assistant","content":[{"type":"toolCall","id":"g1","name":"bash","arguments":{"command":"git status"}}]}'
  pm 2026-10-15T10:00:01Z '{"role":"toolResult","toolCallId":"g1","toolName":"bash","isError":true,"content":[{"type":"text","text":"fatal: permission denied\nCommand exited with code 1"}]}'
  pm 2026-10-15T10:00:02Z '{"role":"assistant","content":[{"type":"toolCall","id":"g2","name":"bash","arguments":{"command":"git status"}}]}'
  pm 2026-10-15T10:00:03Z '{"role":"toolResult","toolCallId":"g2","toolName":"bash","isError":false,"content":[{"type":"text","text":"ok"}]}'
} >"$SANDBOX/pi-rec/p/test.jsonl"
OUTR=$(rec_mine "$SANDBOX/pi-rec")
g=$(jq -c '.groups[] | select(.kind=="recovery")' <<<"$OUTR")
assert_eq "1" "$(jq -s 'length' <<<"$g")" "fail then success emits one recovery group"
assert_eq "1" "$(f "$g" .count)" "one fail->success sighting counts 1"
assert_eq "pi" "$(f "$g" .source)" "recovery source pi"
assert_eq "2" "$(f "$g" '.evidence[0] | split(", ") | length')" "the recovery carries both evidence pointers"
assert_eq "true" "$(f "$g" '.samples[0] | test("permission denied")')" "the label is the sanitized bashdiag"
assert_eq "false" "$(jq 'tostring | test("git status")' <<<"$g")" "no raw command in the recovery"
# fail then fail: no recovery
{ echo '{"type":"session","cwd":"/w/ECFX-51"}'
  pm 2026-10-15T10:01:00Z '{"role":"assistant","content":[{"type":"toolCall","id":"g3","name":"bash","arguments":{"command":"rg x"}}]}'
  pm 2026-10-15T10:01:01Z '{"role":"toolResult","toolCallId":"g3","toolName":"bash","isError":true,"content":[{"type":"text","text":"rg: error\nCommand exited with code 2"}]}'
  pm 2026-10-15T10:01:02Z '{"role":"assistant","content":[{"type":"toolCall","id":"g4","name":"bash","arguments":{"command":"rg y"}}]}'
  pm 2026-10-15T10:01:03Z '{"role":"toolResult","toolCallId":"g4","toolName":"bash","isError":true,"content":[{"type":"text","text":"rg: error\nCommand exited with code 2"}]}'
} >"$SANDBOX/pi-rec/p/test.jsonl"
OUTR=$(rec_mine "$SANDBOX/pi-rec")
assert_eq "0" "$(jq '[.groups[]|select(.kind=="recovery")]|length' <<<"$OUTR")" "fail then fail emits no recovery"
# a different bash family's success does not recover the failure
{ echo '{"type":"session","cwd":"/w/ECFX-52"}'
  pm 2026-10-15T10:02:00Z '{"role":"assistant","content":[{"type":"toolCall","id":"g5","name":"bash","arguments":{"command":"git status"}}]}'
  pm 2026-10-15T10:02:01Z '{"role":"toolResult","toolCallId":"g5","toolName":"bash","isError":true,"content":[{"type":"text","text":"fatal: permission denied\nCommand exited with code 1"}]}'
  pm 2026-10-15T10:02:02Z '{"role":"assistant","content":[{"type":"toolCall","id":"g6","name":"bash","arguments":{"command":"rg y"}}]}'
  pm 2026-10-15T10:02:03Z '{"role":"toolResult","toolCallId":"g6","toolName":"bash","isError":false,"content":[{"type":"text","text":"ok"}]}'
} >"$SANDBOX/pi-rec/p/test.jsonl"
OUTR=$(rec_mine "$SANDBOX/pi-rec")
assert_eq "0" "$(jq '[.groups[]|select(.kind=="recovery")]|length' <<<"$OUTR")" "a different bash family's success is not a recovery"
# two independent fail->success sightings group to count 2
{ echo '{"type":"session","cwd":"/w/ECFX-53"}'
  pm 2026-10-15T10:03:00Z '{"role":"assistant","content":[{"type":"toolCall","id":"h1","name":"bash","arguments":{"command":"git status"}}]}'
  pm 2026-10-15T10:03:01Z '{"role":"toolResult","toolCallId":"h1","toolName":"bash","isError":true,"content":[{"type":"text","text":"fatal: permission denied\nCommand exited with code 1"}]}'
  pm 2026-10-15T10:03:02Z '{"role":"toolResult","toolCallId":"h1","toolName":"bash","isError":false,"content":[{"type":"text","text":"ok"}]}'
  pm 2026-10-15T10:03:03Z '{"role":"assistant","content":[{"type":"toolCall","id":"h2","name":"bash","arguments":{"command":"git log"}}]}'
  pm 2026-10-15T10:03:04Z '{"role":"toolResult","toolCallId":"h2","toolName":"bash","isError":true,"content":[{"type":"text","text":"fatal: permission denied\nCommand exited with code 1"}]}'
  pm 2026-10-15T10:03:05Z '{"role":"toolResult","toolCallId":"h2","toolName":"bash","isError":false,"content":[{"type":"text","text":"ok"}]}'
} >"$SANDBOX/pi-rec/p/test.jsonl"
OUTR=$(rec_mine "$SANDBOX/pi-rec")
assert_eq "2" "$(jq '[.groups[]|select(.kind=="recovery")][0].count' <<<"$OUTR")" "two fail->success sightings group to count 2"
# Claude fail->success also emits a recovery
mkdir -p "$SANDBOX/cp-rec/-proj"
{ tu 2026-10-15T10:04:00Z c1 "git status" /w/ECFX-54
  tr_ 2026-10-15T10:04:01Z c1 "fatal: permission denied\nExit code 1" /w/ECFX-54
  tu 2026-10-15T10:04:02Z c2 "git status" /w/ECFX-54
  cl 2026-10-15T10:04:03Z /w/ECFX-54 '{"role":"user","content":[{"type":"tool_result","tool_use_id":"c2","is_error":false,"content":"ok"}]}' user
} >"$SANDBOX/cp-rec/-proj/s1.jsonl"
OUTR=$(CLAUDE_PROJECTS_DIR="$SANDBOX/cp-rec" FRICTION_DIR="$SANDBOX/none" RUN_DAY_DIR="$SANDBOX/none" DIARY_DIR="$SANDBOX/none" PI_SUB_STATE_DIR="$SANDBOX/none" PI_SESSIONS_DIR="$SANDBOX/none" "$SCRIPT" --ledger "$LEDGER" --date "$D" 2>"$SANDBOX/stderr")
assert_eq "1" "$(jq '[.groups[]|select(.source=="claude" and .kind=="recovery")]|length' <<<"$OUTR")" "Claude fail then success emits a recovery"
assert_eq "2" "$(jq '[.groups[]|select(.source=="claude" and .kind=="recovery")][0].evidence[0] | split(", ") | length' <<<"$OUTR")" "the Claude recovery carries both pointers"
# pi-sub: auto_retry_start then how=done is a recovery; how=failed is not
mkdir -p "$SANDBOX/ps-rec/a-ok" "$SANDBOX/ps-rec/a-bad"
echo '{"id":"a-ok","started_at":"2026-10-15T07:00:00.000Z"}' >"$SANDBOX/ps-rec/a-ok/meta.json"
echo '{"code":0,"how":"done","ended_at":"2026-10-15T08:00:00.000Z"}' >"$SANDBOX/ps-rec/a-ok/exit.json"
printf '%s\n' '{"type":"auto_retry_start","attempt":1,"errorMessage":"Connection error."}' >"$SANDBOX/ps-rec/a-ok/events.jsonl"
echo '{"id":"a-bad","started_at":"2026-10-15T07:00:00.000Z"}' >"$SANDBOX/ps-rec/a-bad/meta.json"
echo '{"code":1,"how":"failed","ended_at":"2026-10-15T08:00:00.000Z"}' >"$SANDBOX/ps-rec/a-bad/exit.json"
printf '%s\n' '{"type":"auto_retry_start","attempt":1,"errorMessage":"Connection error."}' >"$SANDBOX/ps-rec/a-bad/events.jsonl"
OUTR=$(rec_mine "$SANDBOX/none" "$SANDBOX/ps-rec")
assert_eq "1" "$(jq '[.groups[]|select(.source=="pi-sub" and .kind=="recovery")]|length' <<<"$OUTR")" "pi-sub retry then done emits one recovery"
assert_eq "2" "$(jq '[.groups[]|select(.source=="pi-sub" and .kind=="recovery")][0].evidence[0] | split(", ") | length' <<<"$OUTR")" "the pi-sub recovery carries both pointers"
# threshold: the ledger admits a recovery only at 2 independent sightings
mkdir -p "$SANDBOX/rec-wiki"
jq -n --arg s "pi:recovery:permission denied (exit code <n>)" '{date:"2026-10-15",groups:[{sig:$s,source:"pi",kind:"recovery",count:1,keys:[],confidence:"high",samples:["permission denied (exit code 1)"],evidence:["/p:1, /p:2"]}]}' >"$SANDBOX/rec1.json"
FRICTION_WIKI="$SANDBOX/rec-wiki" "$TEST_DIR/friction-ledger" apply --date 2026-10-15 --mine-json "$SANDBOX/rec1.json" >/dev/null 2>&1
assert_eq "0" "$(ls "$SANDBOX/rec-wiki"/F-*.md 2>/dev/null | wc -l | tr -d ' ')" "one recovery sighting is not a ledger entry"
jq -n --arg s "pi:recovery:permission denied (exit code <n>)" '{date:"2026-10-15",groups:[{sig:$s,source:"pi",kind:"recovery",count:2,keys:[],confidence:"high",samples:["permission denied (exit code 1)"],evidence:["/p:1, /p:2"]}]}' >"$SANDBOX/rec2.json"
FRICTION_WIKI="$SANDBOX/rec-wiki" "$TEST_DIR/friction-ledger" apply --date 2026-10-15 --mine-json "$SANDBOX/rec2.json" >/dev/null 2>&1
assert_eq "1" "$(ls "$SANDBOX/rec-wiki"/F-*.md 2>/dev/null | wc -l | tr -d ' ')" "two recovery sightings make a ledger entry"

echo "friction-mine — ledger"
g=$(grp "changes-since:auth:outlook not connected")
assert_eq "F-001|proposed" "$(f "$g" '[.known,.ledger_status]|join("|")')" "ledger signature match sets known and ledger_status"
assert_eq "null" "$(f "$g" '.regression')" "proposed is not a regression"
g=$(grp "wait-for:service_down:gitlab down <n>h")
assert_eq "F-002|fixed|true" "$(f "$g" '[.known,.ledger_status,.regression]|join("|")')" "fixed + seen again -> regression:true"
assert_eq "null|null" "$(f "$(grp 'diary:auth:google calendar not connected')" '[.known,.ledger_status]|map(tostring)|join("|")')" "unmatched group: known null, ledger_status null"

echo "friction-mine — last_seen"
assert_eq "2026-10-15T06:05:00Z" "$(f "$(grp 'changes-since:auth:outlook not connected')" .last_seen)" "friction log: the latest ts, offset converted to UTC"
assert_eq "2026-10-15T07:31:30Z" "$(f "$(grp 'claude:tool_error:bash: exit code <n>')" .last_seen)" "Claude transcript: the latest entry timestamp"
assert_eq "2026-10-15T07:01:10Z" "$(f "$(grp 'pi:tool_error:bash: <n> failing')" .last_seen)" "pi transcript: the entry timestamp"
assert_eq "null" "$(f "$(grp 'run-state:retry:item retried: retries=<n>')" .last_seen)" "a source without times: null"
assert_eq "null" "$(f "$(grp 'claude:retry:repeated failing command x<n>: bash glab mr view <n>')" .last_seen)" "retry records carry no time: null"
OUT2=$(FRICTION_DIR="$FR" RUN_DAY_DIR="$RD" DIARY_DIR="$DY" PI_SUB_STATE_DIR="$PS" CLAUDE_PROJECTS_DIR="$CP" PI_SESSIONS_DIR="$PI" "$SCRIPT" --ledger "$SANDBOX/none.md" --date $D); assert_eq "0" "$?" "a missing ledger is fine"
assert_eq "null" "$(jq -r '.groups[]|select(.sig=="changes-since:auth:outlook not connected")|.known' <<<"$OUT2")" "and nothing is known"

echo "friction-mine — coach-mine"
STUB="$SANDBOX/coach-stub"
cat >"$STUB" <<'EOT'
#!/bin/sh
echo '{"groups":[{"sig":"user:repeat:post the replies","source":"user","kind":"repeat","count":3,"days":2,"keys":[],"confidence":"high","samples":["post the replies"],"evidence":["/x:1"]},{"sig":"wait-for:service_down:gitlab down <n>h","source":"user","kind":"repeat","count":2,"days":1,"keys":[],"confidence":"low","samples":[],"evidence":[]}],"concepts":[{"harness":"claude","session":"s1","at":"2026-10-15T07:00:00Z","question":"what is x","answer":"x is y"}]}'
EOT
chmod +x "$STUB"
OUT=$(COACH_MINE="$STUB" mine --date $D)
g=$(grp "user:repeat:post the replies")
assert_eq "repeat|3|2|null" "$(f "$g" '[.kind,.count,.days,.known]|map(tostring)|join("|")')" "coach-mine groups are merged, days kept"
assert_eq "F-002|fixed|true" "$(f "$(grp 'wait-for:service_down:gitlab down <n>h' | jq -c 'select(.kind=="repeat")')" '[.known,.ledger_status,.regression]|join("|")')" "coach groups get the ledger lookup too"
assert_eq "what is x" "$(jq -r '.concepts[0].question' <<<"$OUT")" "concepts pass through at the top level"
assert_eq "yes" "$(jq -e '[.groups[]|select(.sig=="changes-since:auth:outlook not connected")]|length == 1' <<<"$OUT" >/dev/null && echo yes || echo no)" "friction-mine's own groups are still there"
printf '#!/bin/sh\nexit 1\n' >"$SANDBOX/coach-fail"; chmod +x "$SANDBOX/coach-fail"
OUT=$(COACH_MINE="$SANDBOX/coach-fail" mine --date $D); RC=$?
assert_eq "0" "$RC" "a failing coach-mine does not fail friction-mine"
assert_eq "yes" "$(jq -e '(.groups|length) > 0 and .concepts == []' <<<"$OUT" >/dev/null && echo yes || echo no)" "its own groups still print, concepts empty"
assert_eq "1" "$(wc -l <"$SANDBOX/stderr" | tr -d ' ')" "and one stderr line says so"

echo "friction-mine — date filtering"
OUT=$(mine --date 2026-10-14)
assert_eq "old:other:yesterday" "$(jq -r '.groups[]|select(.source=="old")|.sig' <<<"$OUT")" "--date 2026-10-14 reads that day's events"
assert_eq "yes" "$(jq -e '[.groups[].sig|select(startswith("changes-since"))]|length == 0' <<<"$OUT" >/dev/null && echo yes || echo no)" "and none of the 15th's"
assert_eq "yes" "$(jq -e '[.groups[]|select(.sig|test("old failure"))]|length == 1' <<<"$OUT" >/dev/null && echo yes || echo no)" "Claude entries of the 14th are found on the 14th"
OUT=$(mine --date 2026-01-01); assert_eq '{"date":"2026-01-01","user_signals":[],"groups":[],"concepts":[]}' "$(jq -c . <<<"$OUT")" "a quiet day gives an empty group list"
mine --date nope >/dev/null; assert_eq "1" "$?" "a bad --date is an error"

echo
echo 'friction-mine — live'
live() { mine --live --since 2026-10-15T07:01:00Z --date "$D" "$@"; }
live >/dev/null && fail 'invalid complete log line fails closed' '' || pass 'invalid complete log line fails closed'
{ echo '{"ts":"2026-10-15T07:00:59Z","kind":"guard","sig":"old"}'
  echo '{"ts":"2026-10-15T10:01:00+03:00","kind":"guard","sig":"new"}'
  echo '{"kind":"capture","harness":"pi","tool":"bash","session":"p1","call_id":"ancient","ts":"2026-10-15T07:00:59Z"}'
  for id in c1 late late; do echo "{\"kind\":\"capture\",\"harness\":\"pi\",\"tool\":\"bash\",\"session\":\"p1\",\"call_id\":\"$id\",\"ts\":\"2026-10-15T20:59:59Z\"}"; done
  echo '{"kind":"capture","harness":"claude","tool":"Bash","session":"s1","call_id":"n1","ts":"2026-10-15T07:21:30Z"}'
} >"$FR/$D.jsonl"
touch -t 202610150900 "$RD/$D.md" "$DY/$D.md"
mkdir -p "$DY/.agent"
printf '## job\n- 09:00 blocked: ancient\n- 10:02 blocked: recent\n' >"$DY/.agent/$D.md"
mkagent overnight 2026-10-14T07:00:00Z
echo '{"how":"failed","ended_at":"2026-10-15T07:01:00Z","error":"overnight"}' >"$PS/overnight/exit.json"
echo '{"how":"failed","ended_at":"2026-10-15T07:00:00Z","error":"ancient"}' >"$PS/a-timeout/exit.json"
mkagent a-recovered 2026-10-15T07:00:00.000Z
echo '{"code":0,"how":"done","ended_at":"2026-10-15T08:00:00.000Z"}' >"$PS/a-recovered/exit.json"
printf '%s\n' '{"type":"auto_retry_start","attempt":1,"errorMessage":"Connection error.","timestamp":"2026-10-15T07:05:00.000Z"}' >"$PS/a-recovered/events.jsonl"
mkagent a-retry-failed 2026-10-15T07:00:00.000Z
echo '{"code":1,"how":"failed","ended_at":"2026-10-15T08:00:00.000Z","error":"still broken"}' >"$PS/a-retry-failed/exit.json"
printf '%s\n' '{"type":"auto_retry_start","attempt":1,"errorMessage":"Connection error.","timestamp":"2026-10-15T07:05:00.000Z"}' >"$PS/a-retry-failed/events.jsonl"
P="$PI/--proj--/2026-10-15T07-00-00-000Z_p1.jsonl"
{ pm 2026-10-15T07:03:00Z '{"role":"user","content":"stop always generated messages right now"}' | jq -c '.message.isMeta=true'
  pm 2026-10-15T07:03:01Z '{"role":"user","content":"   # /run-day always generated"}'
  pm 2026-10-15T07:03:02Z '{"role":"user","content":"never generated"}' | jq -c '.type="custom_message"'
  pm 2026-10-15T07:03:03Z '{"role":"user","content":[{"type":"text","text":"always typed here"}]}' | jq -c '.id="orig"'
} >>"$P"
{ echo '{"type":"session","id":"branch","parentSession":"/fake/2026-10-15_p1.jsonl","timestamp":"2026-10-15T07:04:00Z"}'
  jq -c 'select(.message.toolCallId=="c1" or .id=="orig")' "$P"
} >"$PI/--proj--/resume.jsonl"
{ us 2026-10-15T07:03:00Z 'stop always generated messages right now' | jq -c '.isSidechain=true'
  us 2026-10-15T07:03:01Z 'never generated' | jq -c '.message.role="assistant"'
  us 2026-10-15T07:03:02Z 'never generated' | jq -c '.isCompactSummary=true'
  us 2026-10-15T07:03:03Z 'never generated' | jq -c '.message.content=[{type:"tool_result"},{type:"text",text:"stop always generated messages right now"}]'
  us 2026-10-15T07:00:59.999Z 'always generated too early'
  us 2026-10-15T07:10:00Z 'Recovery notice: never generated'
  for i in $(seq 1 43); do us 2026-10-15T07:10:00Z "always check number $i"; done
  printf '{"type":'
} >"$CP/-proj/ordinary.jsonl"
OUT=$(COACH_MINE="$SANDBOX/coach-fail" live); assert_eq 0 "$?" 'live skips coach and tolerates incomplete tail'
assert_eq 1 "$(jq '[.groups[]|select(.source=="pi-sub" and .kind=="recovery")]|length' <<<"$OUT")" 'live pi-sub retry then done emits one recovery'
assert_eq true "$(jq '[.groups[]|select(.source=="pi-sub" and .kind=="recovery")][0].evidence[0]|contains("a-recovered")' <<<"$OUT")" 'the live recovery names the recovered agent'
assert_eq 2 "$(jq '[.groups[]|select(.source=="pi-sub" and .kind=="recovery")][0].evidence[0]|split(", ")|length' <<<"$OUT")" 'the live pi-sub recovery carries both pointers'
assert_eq 0 "$(jq '[.groups[]|select(.source=="pi-sub" and .kind=="recovery" and (.evidence[0]|contains("a-retry-failed")))]|length' <<<"$OUT")" 'live pi-sub retry then fail is not a recovery'
assert_eq 1 "$(f "$OUT" '.pending_pointers|length')" 'duplicate unresolved pointer pending once; filtered exit resolves'
assert_eq 1 "$(f "$(grp 'pi:tool_error:bash: <n> failing')" .count)" 'Pi header id reconciled once'
assert_eq 8 "$(f "$(grp 'claude:tool_error:bash: exit code <n>')" '.event_ids|unique|length')" 'distinct identical failures'
assert_eq true "$(f "$OUT" 'all(.groups[]; .count==(.event_ids|unique|length)) and any(.groups[]; .kind=="retry")')" 'one stable ID per occurrence including retries'
assert_eq true "$(f "$OUT" 'any(.groups[];.sig=="new") and any(.groups[];.sig|contains("recent")) and any(.groups[];.sig|contains("overnight")) and all(.groups[];.sig|test("ancient|^old$|generated|outlook|needs you")|not)')" 'activation across logs, diary, run, child exits and corrections'
assert_eq true "$(f "$OUT" '(.user_signals|length)>40 and all(.user_signals[]; (.origin|length)>0 and (.text|contains("generated")|not))')" 'human signals uncapped with origins'
assert_eq p1 "$(f "$(sg 'always typed here')" .session)" 'original provenance on resume, once'
assert_eq yes "$([ "$OUT" = "$(live)" ] && echo yes)" 'stable cumulative replay'
{ echo '{"type":"session","id":"runner"}'
  pm 2026-10-15T07:10:00Z '{"role":"user","content":"You are the friction classifier. Always generated"}'
  pm 2026-10-15T07:10:01Z '{"role":"assistant","errorMessage":"generated worker failure"}'
} >"$PI/--proj--/worker.jsonl"
assert_eq yes "$([ "$OUT" = "$(live)" ] && echo yes)" 'worker excluded'
COACH_MINE="$SANDBOX/coach-fail" live --coach >/dev/null && fail 'coach failure retried' '' || pass 'coach failure retried'
pm 2026-10-15T21:00:01Z '{"role":"toolResult","toolCallId":"late","toolName":"bash","isError":true,"content":"late failure"}' >>"$P"
OUT=$(live --coach)
assert_eq '0|0|true' "$(f "$OUT" '[(.pending_pointers|length),([.groups[]|select(.sig|contains("late failure"))]|length),any(.groups[];.kind=="restated" and (.event_ids|length)==.count)]|join("|")')" 'midnight pointer clears; coach included explicitly'
OUT=$(live --date 2026-10-16)
assert_eq 1 "$(f "$(grp 'pi:tool_error:bash: late failure')" .count)" 'late result counted only on transcript date'
printf 'bad\n' >"$PS/a-retry/events.jsonl"
live >/dev/null && fail 'broken child log fails closed' '' || pass 'broken child log fails closed'
: >"$PS/a-retry/events.jsonl"
printf 'bad\n' >>"$CP/-proj/ordinary.jsonl"
live >/dev/null && fail 'broken transcript fails closed' '' || pass 'broken transcript fails closed'
echo "friction-mine: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

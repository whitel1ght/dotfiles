#!/bin/bash
# Tests for bin/location-guard, the PreToolUse hook that keeps agents from
# learning the user's real location (home IP, routing files, local hints).
# Each case feeds it the JSON Claude Code (and pi's claude-hooks extension)
# sends for a Bash call.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/location-guard"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
run() { # run <command> -> exit code of the hook
    jq -n --arg c "$1" '{hook_event_name:"PreToolUse", tool_name:"Bash", tool_input:{command:$c}}' \
        | "$SCRIPT" >/dev/null 2>"$ERR"
}
blocks() { run "$2"; local code=$?; [ "$code" -eq 2 ] && pass "$1" || fail "$1" "exit $code for: $2"; }
allows() { run "$2"; local code=$?; [ "$code" -eq 0 ] && pass "$1" || fail "$1" "exit $code for: $2 ($(cat "$ERR"))"; }

ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT

echo "proxy and SSH routing files"
blocks "cat of ssh config" 'cat ~/.ssh/config'
blocks "cat of known_hosts" 'cat ~/.ssh/known_hosts'
blocks "absolute ssh path" 'head /Users/x/.ssh/config'
blocks "quoted HOME ssh path" 'cat "$HOME/.ssh/config"'
blocks "copying ssh config out" 'cp ~/.ssh/config /tmp/x'
blocks "editor on ssh config" 'nvim ~/.ssh/config'
blocks "rg over a relative proxy file" 'rg x proxy/config.template.json'
blocks "cat of the dotfiles proxy dir" 'cat ~/projects/dotfiles/proxy/config.json'
blocks "worktree copy of proxy" 'less ~/projects/worktrees/dotfiles/location-guard/proxy/sing-box.json'
blocks "sing-box config" 'cat /usr/local/etc/sing-box/config.json'
blocks "grep into sing-box" 'grep x /usr/local/etc/sing-box/config.json'
blocks "proxyctl status" 'proxyctl status'
blocks "proxyctl by path" '~/projects/dotfiles/bin/proxyctl restart'
blocks "bare proxy operand" 'ls proxy'
blocks "sed on a proxy file" 'sed -n 1p proxy/config.template.json'
blocks "awk on a proxy file" "awk '{print}' proxy/config.template.json"
blocks "bat on a proxy file" 'bat proxy/config.template.json'
blocks "open of ssh config" 'open ~/.ssh/config'

echo "local network and location commands"
blocks "ifconfig" 'ifconfig'
blocks "ifconfig with an interface" 'ifconfig en0'
blocks "ipconfig getifaddr" 'ipconfig getifaddr en0'
blocks "networksetup airport" 'networksetup -getairportnetwork en0'
blocks "systemsetup timezone" 'systemsetup -gettimezone'
blocks "systemsetup network time server" 'systemsetup -getnetworktimeserver'
blocks "scutil dns" 'scutil --dns'
blocks "scutil getinfo" 'scutil --getinfo'
blocks "system_profiler network" 'system_profiler SPNetworkDataType'
blocks "system_profiler airport" 'system_profiler SPAirPortDataType'
blocks "arp table" 'arp -a'
blocks "route get" 'route get default'
blocks "route -n get" 'route -n get default'
blocks "netstat routing table" 'netstat -rn'
blocks "AppleLocale" 'defaults read -g AppleLocale'
blocks "AppleLanguages" 'defaults read -g AppleLanguages'
blocks "AppleITunesCountry" 'defaults read -g AppleITunesCountry'
blocks "readlink of localtime" 'readlink /etc/localtime'
blocks "cat of localtime" 'cat /etc/localtime'
blocks "printenv TZ" 'printenv TZ'
blocks "echo \$TZ" 'echo $TZ'
blocks "echo \${TZ}" 'echo ${TZ}'
blocks "ifconfig inside bash -c" 'bash -c "ifconfig"'
blocks "second command reveals location" 'git status; ifconfig'

echo "date"
blocks "plain date" 'date'
blocks "date +%Z prints the zone" 'date +%Z'
blocks "date -R prints the offset" 'date -R'
blocks "date in a substitution" 'echo $(date)'
blocks "date behind sudo" 'sudo date'
blocks "date inside double quotes" 'bash -c "date"'
blocks "date inside single quotes" "sh -c 'date'"
blocks "date in backticks" 'echo `date`'
blocks "date behind env" 'env date'
blocks "date +%Z" 'date +%Z'
allows "date -u" 'date -u'
allows "date --utc" 'date --utc'
allows "date -u with a format" 'date -u +%Y-%m-%dT%H:%M:%SZ'
allows "epoch seconds" 'date +%s'
allows "epoch in a substitution" 'X=$(date +%s)'
allows "epoch nanoseconds" 'date +%s%N'
allows "date -u inside double quotes" 'bash -c "date -u"'
allows "epoch seconds inside single quotes" "bash -c 'date +%s'"
allows "date -u again" 'date -u'
allows "epoch seconds again" 'date +%s'
allows "epoch nanoseconds again" 'date +%s%N'
allows "update is not date" 'rg update src'
allows "dates is not date" 'git log --grep=dates'

echo "IP-echo hosts"
blocks "curl 2ip.ru" 'curl 2ip.ru'
blocks "curl api.ipify.org" 'curl https://api.ipify.org'
blocks "dig the opendns echo" 'dig +short myip.opendns.com @resolver1.opendns.com'
blocks "wget icanhazip" 'wget -qO- https://icanhazip.com'
blocks "curl ifconfig.me" 'curl ifconfig.me'
blocks "nslookup an echo host" 'nslookup myip.opendns.com'
blocks "host ipinfo.io" 'host ipinfo.io'
blocks "curl ipapi.co" 'curl https://ipapi.co/json'
blocks "python reaching checkip" "python3 -c \"import urllib.request; print(urllib.request.urlopen('https://checkip.amazonaws.com').read())\""
blocks "nc to an echo host" 'nc ip.sb 80'
blocks "curl ident.me" 'curl https://ident.me'
blocks "curl ip-api.com" 'curl http://ip-api.com/json'
blocks "curl seeip.org" 'curl https://seeip.org'
blocks "curl ipwho.is" 'curl https://ipwho.is'
blocks "curl whoer.net" 'curl https://whoer.net'
blocks "curl ipleak.net" 'curl https://ipleak.net'
blocks "curl browserleaks" 'curl https://browserleaks.com/ip'
blocks "curl the google echo" 'curl https://o-o.myaddr.l.google.com'
blocks "curl the cloudflare test" 'curl https://test.tunnel.workers.dev'
blocks "curl whatismyip" 'curl https://whatismyip.com'
blocks "curl wtfismyip" 'curl https://wtfismyip.com'
blocks "curl ipconfig.io" 'curl https://ipconfig.io'
blocks "curl curlmyip" 'curl https://curlmyip.com'
blocks "curl showip.net" 'curl https://showip.net'
blocks "curl myexternalip" 'curl https://myexternalip.com'
blocks "curl ifconfig.ru" 'curl https://ifconfig.ru'
blocks "curl myip.ru" 'curl https://myip.ru'
blocks "curl ifconfig.co" 'curl https://ifconfig.co'
blocks "curl ip.me" 'curl https://ip.me'
blocks "curl the akamai echo" 'curl https://whatismyip.akamai.net'
blocks "curl whoami.akamai" 'curl https://whoami.akamai.net'
allows "longer TLD is not the echo host" 'curl https://2ip.run'
allows "lookalike label is not the echo host" 'curl https://notipify.org'
run 'curl 2ip.ru'
case "$(cat "$ERR")" in *IP*) pass "says why" ;; *) fail "says why" "$(cat "$ERR")" ;; esac
run 'date'
case "$(cat "$ERR")" in *"date -u"*) pass "date block suggests date -u" ;; *) fail "date block suggests date -u" "$(cat "$ERR")" ;; esac

echo "allowed commands"
allows "git push" 'git push origin main'
allows "glab api read" 'glab api user'
allows "ssh to gitlab" 'ssh -T git@gitlab.com'
allows "curl gitlab" 'curl https://gitlab.com'
allows "echo hello" 'echo hello'
allows "git status" 'git status'
allows "system_profiler of another data type" 'system_profiler SPUSBDataType'
allows "a --date flag is not the date command" 'git log --date=short'

echo "other calls"
printf '{"tool_name":"Read","tool_input":{"file_path":"/x"}}' | "$SCRIPT" >/dev/null 2>&1
[ $? -eq 0 ] && pass "non-Bash tools pass (deny rules cover them)" || fail "non-Bash tools pass" "blocked"
printf 'not json' | "$SCRIPT" >/dev/null 2>&1
[ $? -eq 0 ] && pass "bad input never blocks" || fail "bad input never blocks" "blocked"
out="$(python3 -W error -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$SCRIPT" 2>&1)" \
    && pass "compiles without a SyntaxWarning" || fail "compiles without a SyntaxWarning" "$out"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

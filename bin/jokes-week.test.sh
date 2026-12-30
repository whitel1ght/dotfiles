#!/bin/bash
# Tests for bin/jokes-week. curl and pi are stubs on PATH serving fixtures, so no
# network and no LLM: Arctic Shift JSON, archive pages, and a canned ranking.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/jokes-week"
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
has() { case "$2" in *"$3"*) pass "$1" ;; *) fail "$1" "[$3] not in: $2" ;; esac; }
hasnt() { case "$2" in *"$3"*) fail "$1" "[$3] unexpectedly in: $2" ;; *) pass "$1" ;; esac; }
check() { [ "$2" = "$3" ] && pass "$1" || fail "$1" "want [$2], got [$3]"; }

SANDBOX="$(mktemp -d)"
trap 'rm -rf "$SANDBOX"' EXIT
BIN="$SANDBOX/bin"; mkdir -p "$BIN"

# fixed "now" and posts: fresh = now-1d, old = now-8d (outside the 7-day window)
NOW=1795200000
FRESH=$((NOW - 86400))
OLD=$((NOW - 8 * 86400))
FRESH_DATE="$(date -r "$FRESH" +%m/%d/%Y)"
OLD_DATE="$(date -r "$OLD" +%m/%d/%Y)"
FRESH_ISO="$(date -r "$FRESH" +%Y-%m-%d)"
OLD_ISO="$(date -r "$OLD" +%Y-%m-%d)"
FRESH_TS="$(date -u -r "$FRESH" +%Y-%m-%dT%H:%M:%SZ)"
OLD_TS="$(date -u -r "$OLD" +%Y-%m-%dT%H:%M:%SZ)"
FUTURE_ISO="$(date -r $((NOW + 86400)) +%Y-%m-%d)"
LONG="$(python3 -c 'print("x " * 1400)')"
STORY="$(python3 -c 'print("y " * 150)')"  # 300 chars: past the default 240 cap

cat > "$SANDBOX/reddit.json" <<EOF
{"data": [
 {"title": "Joke A setup", "selftext": "Joke A punchline", "score": 500, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/a1"},
 {"title": "Joke A setup", "selftext": "Joke A punchline", "score": 480, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/a2"},
 {"title": "Joke B", "selftext": "", "score": 300, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/b1"},
 {"title": "Low score joke", "selftext": "", "score": 10, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/c1"},
 {"title": "Old joke", "selftext": "", "score": 900, "created_utc": $OLD, "permalink": "/r/TestSub/comments/d1"},
 {"title": "Too long", "selftext": "$LONG", "score": 700, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/e1"},
 {"title": "Story length", "selftext": "$STORY", "score": 600, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/f1"},
 {"title": "Meme caption", "selftext": "", "score": 800, "created_utc": $FRESH, "permalink": "/r/TestSub/comments/g1", "post_hint": "image"}
]}
EOF

cat > "$SANDBOX/lemmy.json" <<EOF
{"posts": [
 {"post": {"id": 101, "name": "Lemmy setup", "body": "Lemmy punchline", "published": "$FRESH_TS"}, "counts": {"score": 250}},
 {"post": {"id": 102, "name": "Lemmy image", "body": "Lemmy image caption", "published": "$FRESH_TS", "url": "https://lemmy.world/pictrs/image/x.jpg", "url_content_type": "image/jpeg"}, "counts": {"score": 900}},
 {"post": {"id": 103, "name": "Lemmy low", "body": "", "published": "$FRESH_TS"}, "counts": {"score": 10}},
 {"post": {"id": 104, "name": "Lemmy old", "body": "", "published": "$OLD_TS"}, "counts": {"score": 900}},
 {"post": {"id": 105, "name": "Lemmy long", "body": "$LONG", "published": "$FRESH_TS"}, "counts": {"score": 800}},
 {"post": {"id": 106, "name": "Lemmy story", "body": "$STORY", "published": "$FRESH_TS"}, "counts": {"score": 700}},
 {"post": {"id": 107, "name": "Joke A setup", "body": "Joke A punchline", "published": "$FRESH_TS"}, "counts": {"score": 550}},
 {"post": {"id": 108, "name": "Lemmy nsfw", "body": "NSFW test", "published": "$FRESH_TS", "nsfw": true}, "counts": {"score": 600}}
]}
EOF

cat > "$SANDBOX/dailyjokes.html" <<EOF
<html><body>
<div class="joke">
  <div class="joke_date_id"><div class="joke_date">$FRESH_DATE from Daily Jokes</div><div class="joke_id">#1</div></div>
  <div class="joke_title"><a href="https://www.dailyjokes.co/joke/fresh-one/"><span>Fresh daily joke</span></a></div>
  <div class="joke_text"><p>Daily joke D text.</p></div>
  <div class="joke_footer">footer</div>
</div>
<div class="joke">
  <div class="joke_date_id"><div class="joke_date">$OLD_DATE from Daily Jokes</div><div class="joke_id">#2</div></div>
  <div class="joke_title"><a href="https://www.dailyjokes.co/joke/old-one/"><span>Old daily joke</span></a></div>
  <div class="joke_text"><p>Old joke E text.</p></div>
  <div class="joke_footer">footer</div>
</div>
</body></html>
EOF

cat > "$SANDBOX/hicks.html" <<EOF
<ol class="joke-list">
<li><a href="/jokes/$FRESH_ISO/"><time datetime="$FRESH_ISO">date</time><span>Fresh &amp; funny.</span></a></li>
<li><a href="/jokes/$FRESH_ISO/"><time datetime="$FRESH_ISO">date</time><span>Fresh &amp; funny.</span></a></li>
<li><a href="/jokes/$OLD_ISO/"><time datetime="$OLD_ISO">date</time><span>Old fallback.</span></a></li>
<li><a href="/jokes/$FUTURE_ISO/"><time datetime="$FUTURE_ISO">date</time><span>Future fallback.</span></a></li>
<li><a href="/jokes/$FRESH_ISO/"><time datetime="$FRESH_ISO">date</time><span>$STORY</span></a></li>
<li><a href="/jokes/$FRESH_ISO/"><time datetime="$FRESH_ISO">date</time><span>  </span></a></li>
<li><a href="/jokes/2026-02-30/"><time datetime="2026-02-30">date</time><span>Invalid date.</span></a></li>
<li><a href="/jokes/$FRESH_ISO/"><time datetime="$OLD_ISO">date</time><span>Mismatched date.</span></a></li>
<li><a href="https://evil.example/jokes/$FRESH_ISO/"><time datetime="$FRESH_ISO">date</time><span>External link.</span></a></li>
</ol>
<li><a href="/jokes/$FRESH_ISO/"><time datetime="$FRESH_ISO">date</time><span>Outside archive.</span></a></li>
EOF

# curl stub: dispatch on URL, ignore the other flags
cat > "$BIN/curl" <<EOF
#!/bin/bash
url="\${@: -1}"
echo "\$url" >> "$SANDBOX/requests"
case "\$url" in
  *arctic-shift*) if [ "\${ARCTIC_DOWN:-}" = 1 ]; then
                    printf '{"data": null, "error": "Technical difficulties"}\n'
                  else
                    cat "$SANDBOX/reddit.json"
                  fi ;;
  *api/v3/post/list*) cat "$SANDBOX/lemmy.json" ;;
  *dailyjokes*)   [ "\${EMPTY_DAILY:-}" = 1 ] || cat "$SANDBOX/dailyjokes.html" ;;
  https://hicksandgiggles.com/jokes/) cat "$SANDBOX/hicks.html" ;;
  *) echo '{}' ;;
esac
EOF
# pi stub: picks candidate 3 (dailyjokes D) then 0 (A), ignoring scores
cat > "$BIN/pi" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$(dirname "$0")/pi-args"
cat > /dev/null
echo "3,0"
EOF
chmod +x "$BIN/curl" "$BIN/pi"

export PATH="$BIN:$PATH" JOKES_NOW="$NOW" JOKES_SUBS=TestSub \
  JOKES_OUT_DIR="$SANDBOX/out" JOKES_MIN_SCORE=50 JOKES_TOP_N=3 \
  JOKES_WIKI_DIR="$SANDBOX/wiki"

echo "llm-ranked run"
: > "$BIN/pi-args"
out="$("$SCRIPT" 2>"$SANDBOX/err")"
check "exit ok" "0" "$?"
has "header has the date" "$out" "# Funniest jokes of the week"
has "first pick is what the LLM chose (dailyjokes)" "$out" "## 1. dailyjokes.co"
has "second pick follows LLM order" "$out" "## 2. r/TestSub"
has "joke text kept" "$out" "Daily joke D text."
has "reddit permalink" "$out" "https://www.reddit.com/r/TestSub/comments/"
has "score shown" "$out" "500 pts"
has "uses the configured qwen token plan provider" "$(cat "$BIN/pi-args")" "qwen-token-plan-individual/qwen3.8-flash"
check "repost deduped (A appears once)" "1" "$(printf '%s\n' "$out" | grep -c 'Joke A punchline')"
hasnt "low-score filtered" "$out" "Low score joke"
hasnt "old post filtered" "$out" "Old joke"
hasnt "too-long post filtered" "$out" "Too long"
hasnt "story-length post filtered at the default cap" "$out" "Story length"
hasnt "image post filtered" "$out" "Meme caption"
hasnt "old daily joke filtered" "$out" "Old joke E text"
check "saved to out dir" "1" "$(ls "$SANDBOX/out" | grep -c '\.md$')"
check "saved to wiki dir" "1" "$(ls "$SANDBOX/wiki" | grep -c '\.md$')"
JOKES_WIKI_DIR="$SANDBOX/nowhere/wiki" "$SCRIPT" --no-llm >/dev/null 2>&1
check "skips wiki copy when the wiki is absent" "0" "$([ -d "$SANDBOX/nowhere/wiki" ] && echo 1 || echo 0)"
has "log counts candidates" "$(cat "$SANDBOX/err")" "unique candidates"

echo "--no-llm ranks by score"
out="$("$SCRIPT" --no-llm 2>/dev/null)"
first="$(printf '%s\n' "$out" | grep '^## 1' )"
has "top-scored joke first without LLM" "$first" "r/TestSub"
hasnt "no pi stub needed" "$(PATH="$SANDBOX/emptybin" "$SCRIPT" --no-llm 2>&1 >/dev/null; echo)" "pi"
has "lemmy source ranked by score" "$out" "lemmy.world/c/dadjokes"
has "lemmy text kept" "$out" "Lemmy punchline"
has "lemmy score shown" "$out" "250 pts"
has "lemmy permalink" "$out" "https://lemmy.world/post/101"

echo "--json dumps candidates"
out="$("$SCRIPT" --json 2>/dev/null)"
check "json parses" "0" "$(printf '%s' "$out" | python3 -c 'import json,sys; json.load(sys.stdin)' >/dev/null 2>&1; echo $?)"
has "json has sources" "$out" '"source"'
hasnt "no fallback request when primary candidates exist" "$(cat "$SANDBOX/requests")" 'hicksandgiggles.com'
check "lemmy candidate parsed and media/low/old/long/nsfw/dupes filtered" "0" "$(printf '%s' "$out" | python3 -c '
import json, sys
c = json.load(sys.stdin)
l = [x for x in c if x["source"] == "lemmy.world/c/dadjokes"]
assert len(l) == 1, l
x = l[0]
assert x["text"] == "Lemmy setup\nLemmy punchline" and x["score"] == 250
assert x["url"] == "https://lemmy.world/post/101"
assert sum("Joke A punchline" in y["text"] for y in c) == 1
assert not any(any(w in y["text"] for w in ("Lemmy image", "Lemmy low", "Lemmy old", "Lemmy long", "Lemmy story", "NSFW test")) for y in c)
' >/dev/null 2>&1; echo $?)"

echo "archive outage stops after the first subreddit"
: > "$SANDBOX/requests"
out="$(ARCTIC_DOWN=1 JOKES_SUBS=Jokes,dadjokes "$SCRIPT" --json 2>"$SANDBOX/down-err")"
check "outage still exits ok via other sources" "0" "$?"
check "outage probes the archive only once" "1" "$(grep -c 'arctic-shift' "$SANDBOX/requests")"
has "outage is logged once" "$(cat "$SANDBOX/down-err")" "Arctic Shift is down"
hasnt "later subreddits are skipped" "$(cat "$SANDBOX/down-err")" "r/dadjokes:"
has "lemmy covers the archive outage" "$out" "lemmy.world/c/dadjokes"

echo "fallback archive when primary sources are empty or unavailable"
: > "$SANDBOX/requests"
out="$(JOKES_SUBS= EMPTY_DAILY=1 JOKES_LEMMY_COMMS= "$SCRIPT" --json 2>"$SANDBOX/fallback-err")"
check "fallback exit ok" "0" "$?"
check "fallback has one valid deduped candidate with provenance and no score" "0" "$(printf '%s' "$out" | python3 -c '
import json, sys
c = json.load(sys.stdin)
assert len(c) == 1 and c[0]["text"] == "Fresh & funny."
assert c[0]["source"] == "hicksandgiggles.com" and c[0]["score"] is None
assert c[0]["url"] == "https://hicksandgiggles.com/jokes/" + sys.argv[1] + "/"
' "$FRESH_ISO" >/dev/null 2>&1; echo $?)"
check "fallback makes only one archive request" "1" "$(grep -c 'hicksandgiggles.com' "$SANDBOX/requests")"
hasnt "fallback makes no lemmy request when disabled" "$(cat "$SANDBOX/requests")" "api/v3/post/list"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]

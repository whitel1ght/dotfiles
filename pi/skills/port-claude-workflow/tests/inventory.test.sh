#!/usr/bin/env bash
# Fixture test for scripts/inventory: a fake ~/.claude and pi dir, then exact rows.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
C="$T/claude"; P="$T/pi"; H="$T/pihome"

mkdir -p "$C/commands" "$C/plugins/on/commands" "$C/plugins/on/skills/s1" "$C/plugins/on/skills/s2" \
  "$C/plugins/on/skills/s3" "$C/plugins/on/skills/s4" "$C/plugins/on/skills/s5" "$P/skills/s3" "$P/skills/s4" "$P/skills/s5" \
  "$C/plugins/on/agents" "$C/plugins/on/hooks" "$C/plugins/on/.claude-plugin" \
  "$C/plugins/off/commands" "$C/plugins/off/.claude-plugin" "$C/plugins/off2/commands" \
  "$C/plugins/claude-inline/.claude-plugin" "$C/plugins/claude-inline/commands" "$C/plugins/claude-inline/skills/is" \
  "$C/plugins/claude-inline/agents" "$C/plugins/claude-inline/hooks" \
  "$C/plugins/nameless/.claude-plugin" "$C/plugins/nameless/commands" \
  "$C/skills/synced/acct1/sx" "$C/skills/synced/acct2/sx" \
  "$P/prompts" "$P/skills/s1" "$H/git/x/skills/s2"
echo x > "$C/commands/c1.md"; echo x > "$C/commands/c2.md"
# lm and ls exist in pi as extension commands, not prompt files.
echo x > "$C/commands/lm.md"; echo x > "$C/commands/ls.md"
echo x > "$C/plugins/on/commands/pc.md"; echo x > "$C/plugins/off/commands/hidden.md"
echo x > "$C/plugins/off2/commands/hidden2.md"
echo x > "$C/plugins/on/skills/s1/SKILL.md"; echo x > "$C/plugins/on/skills/s2/SKILL.md"
echo x > "$C/plugins/on/agents/a1.md"
echo x > "$C/skills/synced/acct1/sx/SKILL.md"; echo x > "$C/skills/synced/acct2/sx/SKILL.md"
echo '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[]}]},"modules":["./m.tsx"]}' > "$C/plugins/on/hooks/hooks.json"
# on is enabled and also named inline: its folder must be listed once, from installed_plugins.json.
echo '{"name":"on"}' > "$C/plugins/on/.claude-plugin/plugin.json"
# A plugin folder Claude loads inline through env.CLAUDE_CODE_PLUGIN_DIRS, not through
# installed_plugins.json (the daily plugin's marketplace copy is off, its folder is watched).
# Its manifest name, not the folder name, names the rows.
echo '{"name":"inline"}' > "$C/plugins/claude-inline/.claude-plugin/plugin.json"
echo x > "$C/plugins/claude-inline/commands/ic.md"; echo x > "$C/plugins/claude-inline/commands/restart-day.md"
echo x > "$C/plugins/claude-inline/commands/unpublish.md"
echo x > "$C/plugins/claude-inline/skills/is/SKILL.md"; echo x > "$C/plugins/claude-inline/agents/ia.md"
echo '{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[]}]},"modules":["./ir.tsx"]}' \
  > "$C/plugins/claude-inline/hooks/hooks.json"
# off is installed but disabled, and its folder is named inline too: Claude loads it, so its
# command is listed once next to the disabled row. off2 is disabled and not named inline: its
# command must stay hidden.
echo '{"name":"off"}' > "$C/plugins/off/.claude-plugin/plugin.json"
# A manifest with no name is skipped, not a fatal error: the user-level rows below still list.
echo '{}' > "$C/plugins/nameless/.claude-plugin/plugin.json"
echo x > "$C/plugins/nameless/commands/nc.md"
echo '{"plugins":{"on@m":[{"installPath":"'"$C/plugins/on"'"}],"off@m":[{"installPath":"'"$C/plugins/off"'"}],"off2@m":[{"installPath":"'"$C/plugins/off2"'"}]}}' \
  > "$C/plugins/installed_plugins.json"
printf '{"enabledPlugins":{"on@m":true},"env":{"CLAUDE_CODE_PLUGIN_DIRS":"%s/plugins/claude-inline:%s/plugins/on:%s/plugins/off:/nonexistent/plugin:%s/plugins/claude-inline/:%s/plugins/nameless"},"hooks":{"WorktreeCreate":[{"hooks":[{"type":"command","command":"wt hook-create"}]}],"SessionEnd":[{"hooks":[{"type":"command","command":"ss hook"}]}]}}\n' \
  "$C" "$C" "$C" "$C" "$C" > "$C/settings.json"
echo x > "$P/prompts/c1.md"; echo x > "$P/skills/s1/SKILL.md"; echo x > "$H/git/x/skills/s2/SKILL.md"
# s1: same content as Claude's. s3: reformatted frontmatter only. s4: changed, recorded
# as adapted. s5: changed, recorded against an older source.
printf -- '---\nname: S3 Skill\ndescription: Does a thing well.\n---\nbody\n' > "$C/plugins/on/skills/s3/SKILL.md"
printf -- '---\nname: s3\ndescription: >-\n  Does a thing\n  well.\n---\n\nbody  \n' > "$P/skills/s3/SKILL.md"
echo 'claude' > "$C/plugins/on/skills/s4/SKILL.md"; echo 'pi' > "$P/skills/s4/SKILL.md"
echo 'claude v2' > "$C/plugins/on/skills/s5/SKILL.md"; echo 'pi' > "$P/skills/s5/SKILL.md"
d4="$("$HERE/scripts/skill-digest" "$C/plugins/on/skills/s4")"
cat > "$T/parity.md" <<'P'
- `hook:on/PreToolUse[Bash]` — covered.
- `skill:sx` — not wanted.
- `command:c2x` — a near miss that must not accept c2.
- `command:lm` — a pi extension registers it.
- `command:ls` — as lm.
- `hook:user/SessionEnd` — a pi extension saves on session_shutdown.
- `command:restart-day` — superseded by pi's /daily-update; delete on the Claude side.
- `command:unpublish` — Claude-only: the Artifact delete stays in Claude.
- `adapted:s5` 000000000000 — adapted against an older source.
P
echo "- \`adapted:s4\` $d4 — pi wording." >> "$T/parity.md"

# Run as a child so the script's own set -e is not suppressed by a command-substitution context.
if ! CLAUDE_DIR="$C" PI_DIR="$P" PI_HOME="$H" PARITY="$T/parity.md" "$HERE/scripts/inventory" > "$T/out"; then
  echo "FAIL inventory: script exited nonzero"; exit 1; fi
out="$(<"$T/out")"
got="$(cut -f1-3 <<<"$out")"
want="$(printf '%s\n' \
  'command	c1	ported' 'command	c2	MISSING' \
  'command	pc	MISSING' 'skill	s1	ported' 'skill	s2	ported' 'agent	a1	MISSING' \
  'skill	s3	ported' 'skill	s4	adapted' 'skill	s5	stale' \
  'hook	on/PreToolUse[Bash]	accepted' 'hook	on/module:m.tsx	MISSING' \
  'plugin	off@m	disabled' 'plugin	off2@m	disabled' \
  'skill	sx	accepted' 'hook	user/WorktreeCreate	MISSING' \
  'command	lm	accepted' 'command	ls	accepted' 'hook	user/SessionEnd	accepted' \
  'command	ic	MISSING' 'command	restart-day	accepted' 'command	unpublish	accepted' \
  'skill	is	MISSING' 'agent	ia	MISSING' 'command	hidden	MISSING' \
  'hook	inline/SessionStart[startup]	MISSING' \
  'hook	inline/module:ir.tsx	MISSING')"
if [ "$(sort <<<"$got")" = "$(sort <<<"$want")" ]; then echo "PASS inventory"; else
  echo "FAIL inventory"; diff <(sort <<<"$want") <(sort <<<"$got") || true; exit 1; fi
# Inline rows take their name and source from the manifest, not the folder (claude-inline):
# the hooks would otherwise be claude-inline/..., and the source column would say claude-inline.
got_src="$(awk -F'\t' '$4=="inline" {print $2"\t"$4}' <<<"$out" | sort)"
want_src="$(printf '%s\n' \
  'ic	inline' 'is	inline' 'ia	inline' 'restart-day	inline' 'unpublish	inline' \
  'inline/SessionStart[startup]	inline' 'inline/module:ir.tsx	inline' | sort)"
if [ "$got_src" = "$want_src" ]; then echo "PASS inventory source"; else
  echo "FAIL inventory source"; diff <(sort <<<"$want_src") <(sort <<<"$got_src") || true; exit 1; fi

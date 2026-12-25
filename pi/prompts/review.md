---
description: Write a weekly, monthly, quarterly or yearly review of past work into ~/wiki/work/reviews
argument-hint: "week|month|quarter|year [period, e.g. 2026-W40, 2026-09, 2026-Q3, 2025]"
---

# Review

Arguments: $ARGUMENTS

The review is for me (a retrospective and a brag doc), built from the record in `~/wiki`.
Numbers come from `daily-stats` and are copied verbatim by this session; a subagent writes the
prose. Subagents never write to the vault: they write to the scratchpad, and this session copies
the checked result in.

Scripts (shared with Claude Code; read-only use): `S=~/projects/dotfiles/claude/daily/scripts`.
Scratchpad: `R=~/.local/state/review/<requested id>` (`mkdir -p` it). Set both again in every
bash call: shell state does not carry over.

## 1. Resolve the period

```bash
~/projects/dotfiles/claude/daily/scripts/review-period <level> [period]
```

It prints one JSON object: `level`, `id`, `from`, `to`, `file` (relative to `~/wiki`), `ended`,
and `children` (the lower-level periods it is built from, same fields). With no period it is the
one that just ended. Exit 2 means the arguments are wrong: show its message and stop. When
`ended` is false, say so and ask whether to continue.

## 2. Find what is missing

A review is built from the level below it: week from diary files, log entries and decisions;
month from its weeks; quarter from its months; year from its quarters. `review-period` returns
one level of `children`: for each child run `review-period <child level> <child id>` to get its
own children (quarter to month to week; year to quarter to month to week), and so on down to
weeks. Month and quarter children are ISO weeks by their Thursday, so a month's first or last
days may fall outside its week children; those days are covered by the period's own
`daily-stats` range.

Make a list of the periods to generate, lowest level first: skip children whose file already
exists under `~/wiki` (their file is read as an input as it stands); include each child whose
file is missing; always include the requested period, replacing its existing file only after I
say so. If the list has more than 4 missing lower-level periods (excluding the requested period
itself), show it and ask before going on.

## 3. Generate each period, in list order

For one period with `from`, `to`, `id`, `level`:

1. Numbers (the `daily-stats` CLI; output is one JSON object, see the spec for its fields):

   ```bash
   STATS="$(daily-stats <from> <to>)"
   printf '%s' "$STATS" | jq -r '"## Numbers\n\n\(.from) to \(.to): \(.days) planned day(s).\n\n- Planned: \(.items.planned)\n- Done: \(.items.done)\n- Blocked: \(.items.blocked)\n- Deferred: \(.items.deferred)\n- Still open: \(.items.open)\n- MRs merged: \(.merged_mrs | length)"' > "$R/numbers-<id>.md"
   printf '\n' >> "$R/numbers-<id>.md"
   loop-week <from> <to> >> "$R/numbers-<id>.md"
   ```

   The `## Attention` block is read-only; a line that says `unavailable` means that
   source was missing and is reported as such, never estimated. If `daily-stats` fails,
   stop and show its error: never estimate numbers.

2. Inputs, as a list of paths (the subagent reads them itself). Write the extraction output to
   scratchpad files, not the terminal:

   ```bash
   X=~/projects/dotfiles/claude/daily/scripts/review-extract
   "$X" logs ~/wiki <from> <to> > "$R/logs-<id>.txt"
   "$X" decisions ~/wiki <from> <to> > "$R/decisions-<id>.txt"
   "$X" diary ~/wiki <from> <to> > "$R/diary-<id>.txt"
   ```

   - week: the paths in `diary-<id>.txt`.
   - month, quarter, year: the child review files, in full (existing ones as they stand, the
     ones just generated included).
   - every level: `logs-<id>.txt` (its first line gives the date range and paths, then each file
     under a `--- path` line) and the decision files listed in `decisions-<id>.txt`.

3. Launch one subagent: `subagent({ role: "worker", model: <chosen>, cwd: "$R", label:
   "review-<id>", task: <the brief below, filled in> })`. `worker` because it must write its
   result file; it never touches `~/wiki`. Pick the model from the live `<subagent_models>`
   list: a mid-tier writer, not the cheapest, since this is prose a person reads (see
   `~/.pi/agent/model-selection.md`). Then end the turn; the `[pi-sub]` wake-up continues here.
   Generate periods one at a time: a month needs its weeks written first.

   > Write the `<level>` review `<id>` (<from> to <to>) for the user's own retrospective. Read `~/wiki/AGENTS.md` and `~/wiki/work/_templates/review-<level>.md` first and follow the template's section headings and order. Do not write frontmatter, a title or a Numbers section: the parent session adds them. Read these inputs: <paths>. The numbers are already written in `<R>/numbers-<id>.md`: do not state any count that is not in that file or in the inputs you can count directly. Output only these sections, with these exact `## ` headings, in this order: **Shipped** (MRs as markdown links, `[repo!iid](url)`, only those in the `done_mr_links` or `merged_mrs` of the stats below), **Per project** (one short paragraph each for ecfx, epicmax, personal where there is anything), **Decisions** (one line each; every line links its decision file or is omitted), **Carry-over & time sinks** (items deferred two or more times, and where time went, from the stats below), **Brag bullets** (3 to 7, impact-phrased: what changed for whom). Every MR link anywhere in the file must appear in the `daily-stats` output below or in a decision or log file you were given: never construct a link. When there are no inputs at all, still write every section, each as `Nothing this period.`; do not ask or stop. Plain, specific, no filler; every claim traceable to an input. Never write anything under `~/wiki`. Write the result to `<R>/review-<id>.md` and reply with only that path. Repeat-deferred items and MR links from `daily-stats`: <the `repeat_deferred`, `done_mr_links` and `merged_mrs` fields of STATS>.

   **Month only**, before assembly, this session runs `~/projects/dotfiles/bin/pi-insights <id>`
   (resolved calendar month, not its week children). Add `### Pi daily Insights` under Carry-over
   & time sinks in the scratchpad draft. Give observed dates vs calendar days, split sessions,
   gaps and exclusions. Separate human intervention candidates from automation and injected events;
   neither repeated prompts nor errors prove corrections. Cross-check sequences (e.g. consecutive
   failures vs next-result success) against dated logs, decisions and weekly outcomes. Call friction
   recurring only on at least two distinct dates. Rank supported **keep / cut / add / enforce**
   proposals by impact and recurrence, citing dates, counts with denominators, counterevidence,
   confidence and a concrete next-month check. No keyword verdicts or quotas. If unavailable or
   unsupported, state the gap instead. Never copy transcript text or arguments or change rules.

4. On the wake-up, assemble and check. The review's shape is fixed by
   `~/wiki/work/_templates/review-<level>.md` (plan-wiki Task 3): frontmatter, then
   `# {{period}} review`, then `## Numbers`, then the five sections. This session fills the
   template's tokens and builds the file; the subagent contributes only the sections after
   Numbers:

   ```bash
   TPL=~/wiki/work/_templates/review-<level>.md
   OUT="$R/review-<id>.full.md"
   ~/projects/dotfiles/claude/daily/scripts/review-extract frontmatter "$TPL" <to> <id> > "$OUT"
   printf '\n# <id> review\n\n' >> "$OUT"
   cat "$R/numbers-<id>.md" >> "$OUT"
   printf '\n' >> "$OUT"
   cat "$R/review-<id>.md" >> "$OUT"
   ```

   `{{date}}` is the period's end date (`to`), `{{period}}` its id; any extra frontmatter keys
   the template carries (a `qmd.metadata` block) are kept. Verify each of these, and fix it
   yourself or re-launch with the failure named if one fails:
   - the frontmatter has `type: review`, `date` and `period`, and no `{{` remains in the file;
   - the `## Numbers` heading appears once and its figures equal `jq '.items'` of
     `daily-stats <from> <to>` (run it again: shell variables do not carry between bash
     calls);
   - every `[...](https://...)` link anywhere in the file appears in `done_mr_links` or
     `merged_mrs` or in a decision or log file given to the subagent;
   - no section is empty (write `Nothing this period.` instead).

   A period with no inputs is still written, without asking: zeros in Numbers and
   `Nothing this period.` in every section. Copy `$R/review-<id>.full.md` to `~/wiki/<file>`
   (`mkdir -p ~/wiki/work/reviews` first).

## 4. Index and commit

```bash
qmd update && qmd embed
git -C ~/wiki add work/reviews
git -C ~/wiki commit -m "wiki: review <id>[, <id>...]"
```

When a regenerated review is identical to the committed one, nothing to commit is fine: say so
and go on.

If `qmd` fails, say so in one line and still commit. Print the path of the requested
review and its Brag bullets. For a requested month also show Pi daily Insights.

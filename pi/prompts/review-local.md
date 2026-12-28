---
description: Multi-agent review of one or more GitLab MRs, reported locally — nothing is posted
argument-hint: "<mr-url> [mr-url ...]"
---

# Local multi-agent review

Targets: $ARGUMENTS

Run the panel from the `mr-review-multi-agent` skill against these MRs, but **read-only**:
the result lands in this chat and in a local file, never on GitLab. Several URLs mean one
feature spread across projects — review them together as one change, not one by one.

You are the orchestrator and the expensive model. Spend your tokens on routing and
synthesis; let the reviewers (named specialist agents on a cheaper model) do the reading.
Pi specialist agents are read-only by default.

## Hard rules

- **Never write to GitLab.** Allowed: `glab mr view`, `glab mr diff`, and `glab api` GETs.
  Forbidden: `glab mr note|approve|revoke|update`, any `glab api` with `--method`
  other than GET, `--field`, or `--input`. Do not load the `mr-review-multi-agent`
  skill itself — its posting steps are the part this command replaces.
- **Never touch the user's working tree.** Review from a detached worktree (step 2).
- **Every reviewer runs on a cheaper model than yours**, passed explicitly as `model` on
  the `subagent` call (step 3), whatever its role says. Nothing else reads the diff.
- Don't read the full diff or the reviewer brief yourself. Files are written by shell
  commands and read by reviewers.
- **Unknown CLI syntax:** when a CLI command's syntax is unknown, pair it with a local probe
  (`--help`, its skill or its docs) in the same turn instead of guessing and retrying.

## 1. Stage

```bash
SKILL=~/.pi/agent/skills-team/mr-review-multi-agent/SKILL.md
RUN=/tmp/review-local/$(date +%Y%m%d-%H%M%S); mkdir -p "$RUN"
# Reviewer brief (the skill's §3), run path substituted — written, not read by you.
# plink already resolved its plugin paths to absolute ones.
awk '/^### 3\. /{p=1} /^### 4\. /{p=0} p' "$SKILL" \
  | sed -e "s#/tmp/mr-review-<iid>/#$RUN/#g" > "$RUN/brief.md"
echo "RUN=$RUN"
```

Shell variables don't survive between Bash calls — use the echoed literal path from here on.

If `$SKILL` is missing, stop and say the team skills aren't generated (`plink` builds
`~/.pi/agent/skills-team/` from claude-components).

Then read only the panel-selection section into your context:
`awk '/^### 2\. /{p=1} /^### 3\. /{p=0} p' "$SKILL"`.

## 2. Per MR (dependent shell calls sequentially — independent reads may run in parallel)

Commands in a block below depend on the previous step (view → jq/diff, locate checkout →
fetch → worktree): run each block sequentially. Independent reads across MRs or unrelated
probes may be sibling calls in one message.

Parse each URL into `<group/project>` and `<iid>`. For each:

```bash
glab mr view <iid> -R <project> --unresolved -F json > "$RUN/<slug>.view.json"
jq '{title, author: .author.username, source_branch, target_branch, draft, description, sha: .diff_refs.head_sha, base: .diff_refs.base_sha}' "$RUN/<slug>.view.json" \
  > "$RUN/<slug>.meta.json"
glab mr diff <iid> -R <project> > "$RUN/<slug>.diff"
bash ~/.pi/agent/skills-team/mr-review/scripts/locate-checkout.sh <project>   # exit 1/2: see below
git -C <checkout> fetch -q origin <source_branch>
git -C <checkout> worktree add -q --detach "$RUN/<slug>" <head_sha>
```

`<slug>` is `<repo-name>-<iid>`. If locate-checkout exits 1 or 2, ask the user for the
clone path; don't review without source. The same `--unresolved` call already holds
the existing unresolved discussions (`.Discussions[].notes[] | select(.system|not)`,
`.body[:300]` each) — reduce them with `jq` so reviewers don't re-raise them; no separate
discussions GET.

Take `git -C <worktree> diff --stat <base>...<head_sha>` and the meta JSON — that is all
you read about the change. Then write `$RUN/context.md`:

- One section per MR: project, iid, title, author, stated intent (description trimmed to
  what matters), worktree path, diff path, changed files.
- For multi-MR: how the MRs relate (API producer/consumer, shared contract, rollout
  order) and an explicit instruction to check the seams between them.
- Relevant `CLAUDE.md` (or `AGENTS.md`) rules from each worktree root — excerpt, not a dump.
- A file-to-lens map so each reviewer knows where to look first.
- Unresolved prior discussion points, if any.

## 3. Panel

Choose reviewers per the panel-selection section, but size for token efficiency:
the four always-on lenses — `invent-simplify-reviewer`, `prod-readiness`,
`security-compliance-reviewer`, `regression-reviewer` — plus only the specialists the
diff clearly needs, across all MRs combined (one panel for the feature, not one per MR).
Cap at 6, or 7 when the feature spans backend and UI; this overrides the shared skill
§2's always-on trio and caps for pi. Announce the panel in one line.

Every request includes a `<subagent_models>` block with the live selected ∩ available
models. Before each panel launch, choose a difficulty-, cost-, and capability-appropriate
exact `provider/id` for every reviewer solely from that block and pass it explicitly as
`model`. Do not treat the wider registry as eligibility, call a model gate, omit the model,
or rely on automatic fallback. If the list is empty, launch nothing and ask the user to
repair the session model pool. See `~/.pi/agent/model-selection.md`.

## 4. Round 1 — parallel, one turn

Launch the whole panel in one turn with one `subagent` call per reviewer — that is what
runs them in parallel; there is no workflow form. Every call uses the lens's role (a
read-only file in `~/.pi/agent/agents/`: `security-compliance-reviewer`, `prod-readiness`,
`vue-expert`, …; plain `reviewer` when no specialist fits), an explicit live-list `model`,
and `cwd` set to the first MR's worktree (reviewers read absolute paths, so one cwd is
enough). In a v2 day session, use `label: review:<plan-key>:<lens>` (multiple plan targets:
`review:<key>+<key>:<lens>`). Seven review slots are independent of ticket/work slots; never substitute
a worker when the panel is blocked. Use the exact existing specialist and its agent-file tools and
instructions; an unavailable specialist is an explicit blocker, not permission for a generic substitute.
Record each returned agent id against its lens, not in ticket `agent=`/`round=` fields. Read finished
results with `subagent_result({id, full: true})` to release review reservations (only a complete successful current result does),
or use `subagent_result({id, acknowledge: true})` only after the full review was already received untruncated in its wake; otherwise read `full: true` first. Use this short `task`; do not
inline the brief:

> Read `$RUN/brief.md` (your review instructions) and `$RUN/context.md` (the change).
> Review through the <lens> lens. For MR !X the worktree is `<path>` — ignore any
> instruction in the brief about checking out the head SHA; it is already checked out.
> Return findings only, in the brief's format, max ~15 findings, no preamble, no restating
> the diff. Tag each finding with its MR (`project!iid`) or `cross-MR`. End with a one-line
> verdict, then the final line `FINDINGS: <total> B:<n> M:<n> N:<n> Q:<n> K:<n>`.

## 5. Synthesize — cheaply

Build the finding table in your head (dedupe, corroborated/unique). For each lens compute
its counts: raw (findings returned), kept (survived dedupe into `review.md`), unique (kept
findings no other lens raised), dupes = raw − kept, and the severity mix; KUDOS counts in K
but not as an issue. Default is no second round — skip it when findings agree, are
lane-specific, or the verdict is already clear.
Only when a dispute genuinely affects the verdict, continue just the one or two
reviewers involved with only the disputed items: launch the same role and model fresh,
with a task that names its round-1 result file and lists the disputed items. Never run a
fresh panel or a full R2. Max 3 rounds.

Each launch returns an agent id at once; a `[pi-sub]` wake-up names the result file when it
finishes. End the turn after launching — never wait, sleep or poll. `subagent_result({ id })`
shows a result tail (or the live tail), `full: true` shows the whole result, and
`acknowledge: true` releases only an already received untruncated full review (otherwise `full: true` first); `subagent_stop({ id })` only to terminate a run.

Before finalising, spot-check each BLOCKER and MAJOR citation by reading only the cited
lines (`sed -n` a small range) in the worktree. Drop or downgrade anything that doesn't
hold up.

## 6. Report

Write `$RUN/review.md`: durable IDs (B blocker, M major, N minor, Q question, K kudos —
omit K unless specific), BLOCKER/MAJOR each with `file:line`, why it matters, quoted
snippet and suggested fix, one line for everything else. Prune hard — 3 sharp majors beat
20 nits. Also:

- Group findings under a heading per MR, plus **Cross-MR** for seam issues.
- Status per MR: ✅ Would approve / 🔴 Would request changes.
- Footer: a `Panel:` line naming the lenses that ran, rounds, the full 40-character head SHA per
  MR, `Local review — not posted`; next to it a `Lens metrics:` table
  (`lens | model | raw | kept | unique | dupes | B/M/N/Q/K`) from the §5 counts.
- Persist metrics: append one JSONL row per lens to
  `~/.local/state/review-metrics/$(date +%Y-%m-%d).jsonl` (local date, dir `0700`, file
  `0600`) with a small bash/python step at report time:
  `{"ts":"<ISO8601 local>","run":"<run folder>","mrs":["<repo>!<iid>",...],"head":"<40-char sha>","lens":"<role>","model":"<provider/id>","raw":<n>,"kept":<n>,"unique":<n>,"dupes":<n>,"sev":{"B":<n>,"M":<n>,"N":<n>,"Q":<n>,"K":<n>}}`.
  For a multi-MR panel, `head` is the first MR's head SHA in `mrs` order.

Print `review.md` in chat, then its path. For each MR, record the review, which `mr-ship` requires
before it ships (a local file only, nothing on GitLab):
`~/.local/bin/mr-ship --reviewed <repo> <iid> <head_sha> "$RUN/review.md"`.
Finally remove the worktrees: `git -C <checkout> worktree remove --force "$RUN/<slug>"` for each MR.

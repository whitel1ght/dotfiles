---
name: handle-ticket
description: >-
  Drive a Jira ticket from "handed to me" to "reviewed MR pushed" — multi-agent investigation and brainstorming, a single approach gate, a feature branch off master, multi-agent implementation, the project's own checks, full browser verification of dashboard/admin UI changes through a Claude Code handoff, a draft MR, then a multi-agent review whose findings are evaluated and fixed locally instead of posted. Use when the user says "handle ticket ECFX-15234", "handle this ticket", "take this ticket", "work this ticket end-to-end", or pastes ticket text with a number and asks you to do it.
---


# Handle Ticket

Take a ticket the user hands you and drive it to a reviewed, pushed MR.

The shape of the work:

```
read ticket → multi-agent investigate + brainstorm → [ask only if genuinely unclear]
                              ↓
                    ✋ APPROACH GATE (the one pause)
                              ↓
      branch off master → multi-agent implement → project checks
                              ↓
        🌐 browser test (dashboard/admin) — Claude Code, up to 3 fix rounds
                              ↓
                      draft MR, pushed
                              ↓
        /mr-review-multi-agent  ── findings NOT posted ──┐
                              ↓                          │
      superpowers:receiving-code-review evaluates them ──┘
                              ↓
     fix what survives → checks → 🌐 re-verify → push → undraft
                              ↓
                           report
```

**One gate, one review cycle, and one MR unless the approved approach names
several.** Open exactly the MRs the approach lists; ask before opening any MR it
does not list. Everything after the approach gate runs unattended, apart from the
Phase 6 browser handoff, which needs the user to start one Claude Code session. Do
not invent further checkpoints — the user chose a single pause deliberately.

## When to invoke

- "Handle ticket ECFX-15234" / "handle this ticket" / "take ECFX-15234"
- Pasted ticket text plus a number and an instruction to do the work
- "Work this end-to-end", "drive this to an MR"

Do NOT invoke for:

- **Questions about a ticket** ("what's going on with ECFX-15234?", "is this
  real?") — that's analysis. Use `/processor-error-triage` or just investigate.
- **A reproducible ECFX bug with EMLs in `/workspace/shared/<TICKET>/`** — use
  `/fix-jira-bug`. It reproduces from the EML first, which is a stronger
  workflow when the artifacts exist. This skill is the general-purpose sibling
  for feature work, refactors, and bugs with no EML reproducer.
- **Reviewing someone else's MR** — that's `/mr-review-multi-agent` directly.

## Input

The user gives you a ticket key (`ECFX-15234`, or bare `15234` — prefix `ECFX-`
if unprefixed), usually with pasted ticket text. Both are useful: the paste is
what the user actually read, the API has the fields, comments and links the
paste drops.

Parse the ticket key from the message. If there is genuinely no number and no
pasted content, ask for one — do not guess.

## Pre-flight

### P1. Resolve the repo

Work happens in the current directory's repo unless the ticket clearly belongs
elsewhere. Resolve the project path and default branch:

```bash
glab repo view --output json 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['path_with_namespace'])"
git symbolic-ref refs/remotes/origin/HEAD | sed 's#refs/remotes/origin/##'
```

The default branch is `master` in the ECFX repos — read it, don't assume. Every
reference to "master" below means *the resolved default branch*.

If the current directory is not a git repo, or the ticket names a component
that clearly lives in another checkout under `~/projects/`, ask which repo
before doing anything else.

### P2. Working tree must be clean

```bash
git status --porcelain
```

If dirty: **stop and ask.** Do not `git stash` uncommitted work on the user's
behalf — it may be work in progress they care about. Offer to stash, but let
them decide.

### P3. Fetch the ticket

Jira is read through `jira-issue` (on top of `jira-api`, which logs in with
`JIRA_USER` / `JIRA_TOKEN` itself; never read the secrets folder or run
`secret` bare).

```bash
jira-issue ECFX-15234 --fields summary,issuetype,status,priority,labels,components,assignee,reporter,parent,issuelinks,comment,description
```

`jira-issue` prints one `Field: value` line per field, with the description and
comments already rendered as plain text, so nothing needs walking. Extract:
summary, type, status, priority, labels, components, description, recent
comments, linked issues, parent epic.

**If it exits non-zero** (Jira's message is on stderr: 401/403/404 — the token
expires periodically, and it was returning 401 when this skill was written) — say
so once, plainly, and continue from the user's pasted text. Do not retry-loop, do
not hunt for other credentials, and do not stop: the paste is usually sufficient.
Only stop if there is no paste *and* no API access.

Note the issue type. A **Story/Task** is feature work — the flow below fits. A
**Bug** with EMLs in `/workspace/shared/<TICKET>/` should go to
`/fix-jira-bug` instead; say so and ask before continuing. An **Epic** is not a
unit of work — ask which child ticket is meant.

## Phase 1 — Investigate and brainstorm (multi-agent, parallel)

The goal of this phase is to arrive at the approach gate with a proposal that
is *grounded in this codebase*, not a plausible-sounding plan.

Do a quick orientation read yourself first — enough to know which files the
ticket touches and hand agents real paths. A `Grep`/`Glob` sweep and two or
three `Read`s, not a full survey.

Then spawn **3–4 agents in parallel — one message, multiple `Agent` calls.**
Sequential spawning wastes wall-clock for no benefit.

**Always include:**

| Agent | Job |
|---|---|
| `Explore` | Map every place the ticket's behaviour is implemented today. Find the *cousins* — sibling providers, other tenants, parallel implementations. Return `file:line` anchors, not prose. |
| `invent-simplify-reviewer` | Challenge the framing. Does the ticket describe the real problem? Is there a smaller change that solves it? Is anything here already solved elsewhere in the repo? |

**Add by change type:**

| Change type | Add |
|---|---|
| Java / Micronaut backend | `java-micronaut-dev` |
| Vue / TS / Vuetify frontend | `frontend-architect`, or `/frontend-panel` if it spans several frontend concerns |
| Python / Flask / SQLAlchemy | `python-architect`, or `/python-panel` if it spans several |
| Schema / migration | `java-micronaut-dev` + read `/flyway-migration-preflight` |
| Receipt / notice processing | `java-micronaut-dev` + read `/receipt-processor-guardrails` |
| Auth, tenancy, crypto, PII | `security-compliance-reviewer` |
| Infra / deployment | `aws-cloud-architect`, `prod-readiness` |

**Subagents (Pi).** Launch each expert with `subagent({ role, model, task, cwd, label })`, one call per expert in the same turn so they run in parallel. `role` is the expert's file stem in `~/.pi/agent/agents/` — drop any `shared:`/`dashboard:`/`backend:` prefix (`prod-readiness` → `prod-readiness`); specialists are read-only, and implementation is always `worker` with the specialist's concrete guidance in the task text. `model` is required: pick an exact `provider/id` from the current request's `<subagent_models>` block per launch — the cheapest likely to succeed for routine lenses, a stronger one for approach gates, security, architecture and review rounds — never a model outside the block, a model gate or a fallback. If the list is empty, launch nothing and ask the user to repair the session model pool. Each child starts empty, so its task carries every path and constraint. Launches return an id at once; end the turn, and a `[pi-sub]` wake-up names each result file as it lands — never wait or poll. See `~/.pi/agent/model-selection.md`.

Each agent brief must carry: the ticket summary and description, the file paths
you found in orientation, the absolute repo path, and — critically — **"read
the actual source before asserting anything; a claim you did not verify against
a file is a guess."** Cap each at ~400 words, focused and actionable.

**Synthesize the responses yourself.** Do not delegate synthesis to another
agent, and do not paste agent output into the proposal verbatim. Where agents
disagree, prefer the argument citing a concrete `file:line` over the abstract
one. Where they disagree on something that actually changes the design, say so
at the gate rather than silently picking a side.

### Ask questions only if necessary

After investigation, not before. The bar: **would two reasonable readings of
the ticket produce materially different work?** If yes, ask. If you can pick a
sensible default and state it, do that instead.

Worth asking about: an ambiguous acceptance criterion, an unstated scope
boundary the ticket implies but doesn't fix, a product decision that isn't
yours (what should the user see when X fails?), a choice between two designs
with real trade-offs.

Not worth asking about: anything the code answers, anything with an obvious
convention in the repo, naming, or "should I write tests?" (yes).

Use `AskUserQuestion`, batch everything into one call, and offer concrete
options with a recommendation — not open-ended prompts.

## Phase 2 — ✋ Approach gate

Present the proposal and **wait**. This is the only pause in the skill; the
whole point is that a wrong turn here is far cheaper to correct than after
implementation.

```markdown
## ECFX-NNNNN — <summary>

**Understanding:** <what the ticket actually asks for, in your words>

**What exists today:** <current behaviour, with file:line anchors>

**Proposed change:**
- `path/to/File.java:120` — <what changes and why>
- `path/to/Other.vue:45` — <...>

**Why this shape:** <tie to existing convention or sibling code — cite it>

**Alternatives considered:** <what you rejected and why — one line each>

**Tests:** <what you'll add, and what each one actually guards>

**Risk:** <what could break; what the tests catch; what they don't>

**Out of scope:** <adjacent problems you found and are deliberately not fixing>

**Panel notes:** <any unresolved disagreement between the agents>
```

Then ask for a go/no-go. If the user redirects, revise and re-present — do not
proceed on a partially-approved approach.

## Phase 3 — Branch

Off the **resolved default branch**, never off whatever is currently checked
out:

```bash
git fetch origin master
git checkout master
git pull --ff-only origin master
git checkout -b dmitry/ECFX-15234_short-slug
```

Branch naming follows the repo's live convention: `dmitry/ECFX-NNNNN_slug`.
Check `git branch -r --sort=-committerdate | head` if unsure — the ECFX repos
use both `dmitry/...` and `claude/...`; prefer `dmitry/` for work the user is
driving.

If `pull --ff-only` fails, master has diverged locally. Stop and ask — do not
force anything.

## Phase 4 — Implement (multi-agent)

Split the approved approach into **independent** units of work. Independence is
the whole test: two agents editing the same file will clobber each other.

- **Genuinely independent units** (separate modules, separate layers with a
  settled interface between them, implementation vs. test-fixtures) → spawn
  agents in parallel, one per unit, each owning a disjoint file set. State the
  file ownership explicitly in each brief.
- **Anything coupled** — and most tickets are — → implement it yourself. A
  single coherent change is not improved by being split across agents that
  cannot see each other's edits.

Do not spawn implementation agents for a two-file change. The multi-agent
requirement is about investigation and review depth; implementation
parallelism is only worth it when the work genuinely decomposes.

Whoever writes the code:

- **Tests land in the same commit as the change.** A test that passes with the
  change reverted is not a test — verify that it fails first.
- Match the surrounding code's style, naming and comment density.
- Touch nothing outside the approved scope. If something blocks compilation,
  fix it surgically and call it out as incidental in the MR description.
- Consult the relevant repo skill where one exists —
  `/java-clean-code-commandments`, `/receipt-processor-guardrails`,
  `/flyway-migration-preflight`, `/secured-endpoint-contract`,
  `/transaction-boundary-validator`.

## Phase 5 — Project checks

Run **the project's own checks**, discovered rather than assumed. Look at
`AGENTS.md`, `package.json` scripts, the Gradle tasks, the Makefile — in that
order — and run what the project actually defines.

Known defaults:

| Repo type | Checks |
|---|---|
| `ecfx-backend` (Gradle) | `GRADLE_OPTS="-Xms2048m -Xmx2048m" ./gradlew --no-daemon :<module>:test --console=plain` and `:<module>:checkstyleMain` |
| `ecfx-dashboard` (npm) | `npm run lint`, `npm run lint:style`, `npm test` |

Scope tests to the touched modules — a full `./gradlew test` is rarely worth
the wall-clock. Run the broader suite only if the change is cross-cutting.

**Everything must pass before the MR exists.** If a check fails on something
you did not touch, verify it fails on master too; if it does, note it as
pre-existing and continue. If it doesn't, you broke it — fix it.

## Phase 6 — Test in the browser (dashboard / admin only)

**Applies when the change touches a UI a human uses** — `ecfx-dashboard` (Vue)
or `ecfx-admin` (Flask/Jinja). Skip entirely for backend-only work and say so
in the report; do not fabricate a browser pass that didn't happen.

Unit tests prove functions behave. They do not prove the feature *works*. A
component can pass every test and still render blank, throw in the console,
break the layout, or wire the button to nothing. This phase closes that gap
before an MR exists.

The Chrome extension tools are not in this harness, and neither is the signed-in
session they would see. The extension runs in the user's Chrome, and only Claude
Code loads it (`claude/CLAUDE.md` → Browser). So this phase is a **handoff**: this
session writes the plan and the exact target, a Claude Code session in the same
worktree runs it, and this session carries on only when the evidence comes back.
Never substitute Playwright, a terminal browser, or a click-through by the user,
and never call Phase 6 done without that evidence: if no Claude Code session ran
it, the UI is unverified.

**Assume the app is already running locally.** This skill does not start dev
servers.

| App | URL | Notes |
|---|---|---|
| `ecfx-dashboard` | `http://localhost:4000` | Vite (`npm run dev` → `dev.sh`) |
| `ecfx-admin` | `http://localhost:5000` | Flask; often `:5001` because macOS AirPlay squats on 5000. Use **`localhost`, never `127.0.0.1`** — the admin app's session/auth depends on it. |

Confirm it's up before testing. If it isn't, say which app and URL you expected
and ask the user to start it rather than guessing at ports or launching it
yourself:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4000
```

### 6a. Derive the test plan from the acceptance criteria

Write the plan down before handing anything over — from the ticket's acceptance
criteria and the approach you got approved at the gate, not from what the code
happens to do. A plan derived from the implementation only proves the code does
what it does. The plan also always covers layout (input heights and label
alignment consistent with neighbouring controls, checked on a screenshot), a
reset for any filters, and undo or cancel for every change action.

Each step is a **URL**, an **action**, and an **observable result**. "Check the
page works" is not a test step. "Save with the date range cleared → expect an
inline validation message, not a 500" is.

### 6b. Hand it to Claude Code

Write the handoff to `/tmp/handle-ticket-<KEY>/qa-handoff-<n>.md`, replacing
`<KEY>` with the ticket key and `<n>` with the round number — counting up across
the ticket's browser passes, round `1` being the full plan and later rounds the
steps that still need evidence. **One file per round**: a later round never
overwrites the plan or the evidence of an earlier one, and the same key and round
number name the file, the card and the session. Carry the literal key and the
target you just confirmed — the absolute worktree path (`pwd -P`), the branch, and
the confirmed URL, not "the repo" or "localhost":

````markdown
# ECFX-15234 — browser QA handoff, round 1

**Worktree:** /Users/dmitry/projects/worktrees/ecfx-dashboard/ECFX-15234
**Branch:** dmitry/ECFX-15234_short-slug
**App:** ecfx-dashboard — <confirmed URL> (HTTP 200)
**Changed:** <one line: what to exercise, and why>

## Steps
Each step is a URL, an action and the observable result.
1. <confirmed URL>/<page> — <action> → <expected result>

## Required coverage
- Happy path: every acceptance criterion, end to end, as a user does it.
- Empty / loading / error states: no data, slow response, failed request.
- Validation and boundaries: blank required fields, wrong types, over-long
  input, out-of-range dates, special characters.
- Layout: input heights and label alignment consistent with neighbouring
  controls, judged on a screenshot.
- A reset for any filter, and undo or cancel for every change action.
- Adjacent regression: the flows nearest the change.

## Evidence to send back
- A screenshot of each key state — the working feature, and each error or empty
  state exercised. The layout check is judged on one of them.
- Console messages after each significant interaction, filtered to
  `error|warn|Uncaught|Failed`. A new error is a failure even when the UI looks
  right; if you can't tell whether it predates this branch, report it as unknown.
- Per step: what happened, and whether the expected result appeared.

## Rules
- Open a new tab for the pass; don't take over a tab I'm using.
- Stay on the branch above. Do not switch this worktree to `master` or any other
  branch to compare results — if something might predate the branch, report it as
  unknown instead.
- Do not trigger native dialogs (`alert`, `confirm`, `prompt`) — they block the
  browser extension and kill its session. If a flow needs one, say so and stop.
````

Then file the handoff on a decisions card (`ask_user`; in a `/run-day` session,
`decide add` with the same text) — not in the chat alone. The session is named
`claude -n <KEY>-qa-r<n>`, the card names the key and the round, and the command
goes in its own fenced block in the card's Context, never only inside an option:

````markdown
**Question:** ECFX-15234 round 1 browser QA — run the handoff session?

`/tmp/handle-ticket-ECFX-15234/qa-handoff-1.md` has the plan, and Phase 7 waits on
its evidence.

```bash
cd /Users/dmitry/projects/worktrees/ecfx-dashboard/ECFX-15234
claude -n ECFX-15234-qa-r1 "Read /tmp/handle-ticket-ECFX-15234/qa-handoff-1.md and run the browser pass it describes in my Chrome. Send back the per-step results, the screenshots and the console output."
```

**Options**
1. You run the session in your Chrome and paste its reply back in the deck.
2. The agent stops here and reports the UI unverified.
````

Say one line in the chat ("asked in decisions: D-<n>"), then end the turn and wait
for that session's reply. Do not run the command and do not open the session
yourself — opening the harness, and with it the signed-in Chrome, is the user's
step. Do not poll it, and do not start Phase 7 while this round has no evidence. If
it never runs, the UI is unverified: stop and say so in the report.

### 6c. Check the evidence

That reply is evidence, not a verdict. Check it against this round's handoff before
accepting it: every step's expected result stated, a screenshot for each key state,
the console output. "Looks fine" with no screenshot and no console read does not
close Phase 6 — hand the missing steps back for another round. A new console error
is a failure even when the UI looks right. Neither side can compare against
`master` from this worktree — switching it off the branch would break the work — so
if an error might predate the branch, record it as unknown: do not claim it is new,
and do not dismiss it. Screenshots are the evidence in the report.

### 6d. When it doesn't work

A browser failure is ordinary unfinished work, not a reason to stop. Diagnose
it, fix it, re-run the Phase 5 checks, and re-test — **up to 3 rounds.**

Fix the actual cause. A change that makes the symptom disappear without
explaining it is not a fix, and the console usually names the real problem.

If it's still broken after 3 rounds, **stop and report** with the failing step,
the console output, and the screenshots. Grinding a fourth round on an approach
that isn't working wastes time the user could spend redirecting you. Each round is
a fresh handoff of the failing steps, not the whole plan, in its own numbered file.
If a round reveals the *approved approach* is wrong — not the implementation, the
approach — stop immediately and say so; that's a gate decision, not a bug fix.

The Claude Code session opens its own tab and closes it when done; this session
never drives the browser itself.

---

## Phase 7 — Draft MR

When the approved approach lists several MRs, run Phases 7–10 once per MR, in
the approach's order, each on its own Phase 3 branch as the approach names it.

Commit, push, open as **draft**. Draft matters: the review cycle in Phase 8 is
still going to push commits, and human reviewers should not be pinged into a
moving target.

```bash
git add <specific files>          # never `git add -A`
git commit -m "$(cat <<'EOF'
ECFX-15234: <short imperative subject>

<what was wrong / what was missing, and who it affects>

<what this change does and why it is the right shape>

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>
Claude-Session: <session url>
EOF
)"
git push -u origin dmitry/ECFX-15234_short-slug
```

Run `/mr-description` for the body first; `glab mr create` is blocked without it.
Use `/commit-msg` if you want the commit message generated. Then:

```bash
glab mr create --draft \
  --title "Draft: ECFX-15234: <subject>" \
  --description "$(cat /tmp/handle-ticket-ECFX-15234/mr-body.md)" \
  --target-branch master \
  --yes
```

Capture the MR IID and URL from the output — Phase 8 needs both.

## Phase 8 — Multi-agent review, findings **not** posted

Invoke `/mr-review-multi-agent` against the MR you just opened.

On Pi, tell it to choose and pass an explicit model for every reviewer from that invocation's current `<subagent_models>` block. Do not carry Phase 1 model choices forward.

> ⚠️ **The review must not be posted to the MR.** That skill's default is to
> auto-post one consolidated comment plus a verdict action and a status label.
> Here it is being used as an *internal* quality gate on your own work — a
> review of your own MR, posted to it, is noise for the humans who review it
> next.

State the suppression explicitly and unmistakably when you invoke it:

> Run the full panel and cross-examination as normal, and produce the
> consolidated findings **as your reply to me**. Do NOT post anything to the
> MR: no `glab mr note`, no `glab api ... /discussions`, no approve, no revoke,
> no label changes, no reviewer assignment. Skip §8 entirely. The MR is mine
> and I am reviewing it before humans see it — the findings come back to me and
> I fix them locally.

Then **verify it obeyed**, because the suppression cuts against that skill's
own hard rule:

```bash
glab mr view <iid> --comments | head -40
```

If a review comment did land on the MR, delete it and say so in the final
report — don't leave it sitting there.

Save the consolidated findings to a file with a `Panel:` line naming the lenses
and the full head SHA, then record the review. Phase 10's `mr-ship` refuses
without it, and only a local file is written:

```bash
~/.local/bin/mr-ship --reviewed <repo> <iid> <head_sha> <findings.md>
```

## Phase 9 — Evaluate the findings

Load `superpowers:receiving-code-review` and apply it to the returned findings.
Its rules govern here: verify before implementing, no performative agreement,
push back with technical reasoning where the finding is wrong.

For **each** finding, do the work of checking it before touching code:

1. **Read the actual source** the finding cites. Reviewers assert; files decide.
2. **Is it correct for *this* codebase?** Check conventions, the target
   language/framework version, and whether the concern is already handled
   elsewhere in the call path.
3. **Is it in scope?** A real problem that the ticket didn't ask about is a
   follow-up, not a reason to grow this MR.
4. **YAGNI check.** If a finding proposes "doing it properly" for something
   nothing calls, grep for callers before building it.

Assign each finding one disposition:

| Disposition | Meaning |
|---|---|
| **FIXED** | Verified real and in scope — fix it. |
| **REJECTED** | Verified wrong for this codebase — record the technical reason. |
| **DEFERRED** | Real but out of scope — note it for a follow-up ticket. |

Fix in order: blockers and anything that breaks or is unsafe first, then simple
corrections, then anything structural. **One at a time, re-running the relevant
test after each** — a batch of fixes that lands together hides which one broke
something.

If a finding is unclear enough that you can't tell what it's asking for, don't
guess at it and don't half-implement — ask the user about that one item while
proceeding with the rest.

## Phase 10 — Re-check, re-verify, push, undraft

Re-run the Phase 5 checks in full.

**Then re-verify in the browser** if Phase 6 applied, through the same 6b handoff
and the next round number — this session still cannot open the app. Review fixes
touch real code and can break a working UI — a passing unit test does not prove the
screen still renders. Write `qa-handoff-<n>.md` for that round with the affected
flows from the Phase 6 plan (not the whole plan) plus a console check, and re-test
any flow a finding touched directly. The same 3-round cap applies, and so does the
evidence gate: a round with no screenshots and no console output is not a pass.

Then:

```bash
git add <files>
git commit -m "ECFX-15234: address review findings

<one line per fix — what changed and which finding it answers>"
git push
~/.local/bin/mr-ship <repo> <iid>   # ready, assigned to me, the team requested as reviewers
```

Update the MR description with anything the review changed materially — a
reviewer reading the description should not be surprised by the diff.

Optionally transition the Jira ticket to *In MR* / *In Review* and attach the
MR link, if the API credentials worked in P3:

```bash
JIRA_BASE="https://ecfxdev.atlassian.net"
curl -s -u "$(secret JIRA_USER):$(secret JIRA_TOKEN)" \
  "$JIRA_BASE/rest/api/3/issue/ECFX-15234/transitions?includeUnavailableTransitions=true"
```

Look the transition ID up — never hardcode it. If the credentials are dead,
say so and let the user move the ticket.

## Phase 11 — Report

One compact summary in chat. No files, no artifacts.

```markdown
**ECFX-15234 — <summary>** → <MR URL> (ready for review)

**Changed:** <2–3 lines, plain language>
**Files:** <n> files, +<a>/−<b>
**Checks:** <what ran, and the result>
**Browser:** <the Claude Code pass: flows verified + states covered, and the console
result — or "n/a, backend-only". If the handoff never ran, say the UI is unverified.
Note anything you could not reach and why.>

**Review:** <n> findings — <x> fixed, <y> rejected, <z> deferred
- REJECTED `F3` — <finding> → <why it's wrong here, citing file:line>
- DEFERRED `F4` — <finding> → <why it's out of scope>

**Follow-ups worth a ticket:** <or "none">
**Not verified:** <anything you couldn't check locally>
```

Report what actually happened. If checks were skipped, say which. If a phase
was degraded — no Jira access, review posted something it shouldn't have — say
that too. A clean-looking report that hides a skipped step is worse than no
report.

## Anti-patterns

- **Reviewing your own work with yourself.** Phases 1 and 8 need *other*
  agents. Reading your own diff again is not review.
- **Letting `/mr-review-multi-agent` post.** Its default is to post; you are
  overriding that. Verify it obeyed rather than assuming.
- **Implementing every finding.** Blind implementation is the failure mode
  `superpowers:receiving-code-review` exists to prevent. A reviewer that hasn't
  read the surrounding code can be confidently wrong.
- **Branching off the current branch.** Always off the resolved default branch,
  freshly pulled.
- **Adding gates.** One pause, at the approach. Asking "shall I proceed?" after
  every phase defeats the point of the skill. The Phase 6 handoff is not a gate:
  there is no question, only a browser session the user has to start.
- **Spawning implementation agents on coupled work.** Agents that cannot see
  each other's edits will clobber a shared file. Split only what genuinely
  decomposes.
- **Calling a UI change done because the tests pass.** Tests prove functions
  behave; they do not prove the feature works. If a human uses it, hand it to a
  Claude Code session for the browser pass in 6b.
- **Testing only the happy path.** Empty, error and validation states are where
  UI bugs live, precisely because nobody exercises them.
- **Ignoring console errors because the page looks fine.** A new console error
  is a failure. Neither session can check `master` from the ticket worktree, so if
  you can't tell whether it predates the branch, record it as unknown — never
  switch the worktree off its branch to compare.
- **Passing Phase 6 without evidence.** No handoff, or a reply with no screenshots
  and no console output, means the UI is unverified. Say so; do not proceed as if
  the phase ran.
- **Asking the user to click through the UI.** The handoff goes to a Claude Code
  session with the Chrome extension, not to the user's patience.
- **Falling back to Playwright or a terminal browser.** Neither sees the signed-in
  session, and a pass in them is not this phase. Stop and say the handoff is what
  is missing.
- **Starting the dev server yourself.** This skill assumes the app is already
  running. Ask rather than guessing at ports or launching processes.
- **Skipping the browser re-verify after review fixes.** Those fixes are real
  code changes and can break a UI that worked ten minutes ago.
- **`git add -A`.** Stage the files you meant to change.
- **Scope creep on the way past.** Adjacent problems become follow-up tickets,
  not extra commits.

## Companion skills

- `/fix-jira-bug` — the reproduction-first sibling for ECFX bugs with EMLs.
- `/mr-review-multi-agent` — Phase 8 (invoked with posting suppressed).
- `superpowers:receiving-code-review` — Phase 9.
- `/frontend-panel`, `/python-panel` — richer specialist panels for Phase 1.
- `/commit-msg`, `/mr-description` — Phase 7.
- `claude/CLAUDE.md` → Browser — the rule the Phase 6 handoff follows: Chrome
  extension in Claude Code, and no silent Playwright or terminal-browser fallback.
- `/qa-comment` — after the MR is ready, for the QA handoff. The Phase 6 handoff
  files and screenshots feed it directly: `qa-handoff-1.md` carries the full plan,
  later rounds the failing steps.

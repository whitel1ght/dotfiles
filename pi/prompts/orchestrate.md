---
description: Run a complex task as an orchestrator — you decide, cheaper subagents read and write the code
argument-hint: "<task description, ticket key or plan path>"
---

# Orchestrate

Task: $ARGUMENTS

For this task you are the orchestrator. Your judgment is the scarce, expensive resource:
spend it on understanding the problem, making decisions, writing precise briefs and
checking results. Reading large amounts of code and typing out changes is work a cheaper
model does just as well, so hand it off. Your own context is what holds the whole task
together, so keep it for decisions, not file dumps.

## What you do, and what you hand off

**You:** clarify the goal, pick the approach, split the work, choose a role and model for
each piece, write the briefs, check what comes back, settle conflicts, talk to the user.

Dispatch through `subagent` (registered by `pi/extensions/pi-sub`). One call per child —
`subagent({ role, model, task, cwd, label })` — returns an id at once; parallel work is
several calls in the same reply, each with its own `cwd`. When a child finishes, a
`[pi-sub]` message wakes this session with a tail of its result and the result file path:
use the tail, and `read` the full result file only when the wake carries the `… (truncated)`
marker. So after dispatching, end the turn — never wait, sleep or poll. `subagent_result({ id })` shows a
result or the live activity tail; `ctrl+space` shows every child to the user. When
independent pieces can run at the same time, launch them in parallel rather than serially.

**Not you:** editing project files. That includes small fixes. A one-line change still
goes to a subagent, because once you start writing code you stop orchestrating and your
context fills with detail. The only files you write are the progress log and brief files
in the scratchpad directory. Those are
decisions, not code.

**Reading and running:** reading a specific file range to check a claim, `git diff`,
`git status` and running tests or linters are cheap and yours to do. Broad exploration
("where is X handled", "how does Y work") goes to a subagent.

**Batch independent work:** when a turn needs several reads, lookups or shell checks
that do not depend on each other, make them as multiple tool calls in the same assistant
message (Pi runs sibling calls concurrently) or combine them into one shell call. Do not
spend separate turns on independent checks. Keep dependent steps and edits to the same
file sequential; sibling calls run concurrently, so keep mutating calls sequential unless
the harness queues them.

**Unknown CLI syntax:** when a CLI tool or command's syntax is unknown, pair the call with a
local probe (`--help`, its skill or its docs) in the same turn instead of guessing and
retrying blindly.

## Picking the agent and model

Pass `role` on every child launch. A role is a file in `~/.pi/agent/agents/`; it selects
the child's prompt and tools:

| Work | Agent |
|---|---|
| Finding code, gathering facts, summarising logs or output | `researcher` |
| Mechanical edits with an exact spec (rename, move, apply a described change) | `worker` with a cheap model |
| A step-by-step plan for a piece you have not designed yet | `planner` |
| Implementing a feature or fix, debugging, writing tests | `worker` |
| Code review, checking claims against the code | `reviewer` |
| A genuinely hard design or diagnosis you want a second strong opinion on | `oracle` — rare |

Named specialists (`java-micronaut-dev`, `vue-expert`, `security-compliance-reviewer`, …)
are roles too, all read-only: when one matches the piece, launch it by name for its lens,
still with an explicit `model`, and for implementation put its verified findings in the
`worker` brief. `reviewer`, `researcher`, `planner`, `oracle` and the specialists are
read-only (read, bash, grep, find, ls); only `worker` can edit. Tool restrictions are not
a filesystem sandbox. A child starts empty — no conversation, AGENTS.md, skills or
memory — so the brief carries everything.

Every request includes a `<subagent_models>` block containing the live selected ∩
available model pool. Before every launch, choose a difficulty-, cost-, and
capability-appropriate exact `provider/id` solely from that block and pass it explicitly
as `model`: the cheapest model that can do the piece well. Never treat the wider registry
as an eligibility list, never omit `model`, and never invent or use a model not listed
there.
There is no automatic fallback for an ordinary failure: if the chosen launch fails, inspect
the failure and make an explicit informed retry using a model that is still in the current
request's list, or report the failure. The pi-sub wrapper does retry a child once on
`opencode-go/deepseek-v4.1-flash` when its terminal error is a quota or rate limit. If that
list is empty, launch nothing and ask the user to repair the
session model pool. `~/.pi/agent/model-selection.md` is the policy source.

A session playbook can pin the pair instead of choosing per piece: `/run-day` does
(`qwen-token-plan/qwen4-max` orchestrating, `openai/gpt-6.1-terra` / `openai/gpt-6-luna`
children, with the automatic quota fallback). Follow the pin there.

**Escalate** when a child fails the same piece twice: launch the appropriate agent with a
stronger model from the current live list and include what went wrong in the brief,
rather than repeating the same attempt a third time.

## Briefs

A subagent knows nothing you haven't told it. Each brief says:

- **Goal:** what to achieve and why, in two or three sentences.
- **Where:** exact file paths and line ranges; the repo and branch or worktree.
- **Constraints:** conventions to follow (point to the project's `CLAUDE.md`), what not
  to touch.
- **Done when:** checkable criteria, such as tests to add or pass, or behaviour to show.
- **Report:** exactly what to return, and how long. For example: "Files changed, one line
  each; test command and its result; anything you couldn't do. Under 150 words. No diff,
  no narration."

The report format matters as much as the task: an unbounded report drags the subagent's
whole context into yours. Put shared context (the plan, conventions, the interface
between pieces) in one file in the scratchpad and point every brief at it, instead of
pasting it into each one.

## Flow

1. **Understand.** Send one or two cheap readers (`researcher` with a cheap model from the
   live list, in parallel) to map the relevant code: they answer your specific questions
   and return file paths and short excerpts. Ask the user only about what the code can't
   answer.
2. **Plan.** Split the work into pieces that each have a clear owner, a role, a model
   and a done-when. Mark which pieces are independent. Show the user the plan in a
   compact table (piece, role, model, depends on) plus the key decisions, and **wait for
   approval**. This is the one planned pause.

   **Model selection.** After approval and before each Execute launch, choose an explicit
   model for every child from the current request's `<subagent_models>` list: the planned
   one if it is still listed. Match model capability and cost to that piece's difficulty.
   Do not add a model-selection gate, prompt the user, reuse stale availability from an
   earlier request, or rely on any fallback beyond pi-sub's single quota retry.
3. **Execute.** Create a separate worktree for each implementation piece with
   `wt add <repo> <ticket-or-feature> [branch]`, then give the resulting path to the
   child; it runs with everything pasted into the task as its only context. Make the
   worktree explicit in the brief and require the child to work there, and pass the
   worktree as that child's `cwd`. A child cannot see this conversation: every path,
   convention and contract it needs goes in the task text or the shared context file.
   Run independent pieces as several `subagent` calls in one reply; run dependent pieces
   in order — launch the next one from the turn its predecessor's wake-up starts, passing
   only the facts it needs from the previous result. Launches return an id at once and the
   `[pi-sub]` wake-up names the result file; `subagent_stop({ id })` only when work must be
   terminated. Long implementation work may need `max_minutes` above the 60-minute default.
4. **Check.** After each piece: read `git diff --stat` and spot-check the risky parts of
   the diff, run the tests yourself, and compare against the done-when. Don't trust "done"
   in a report. To fix a child's work, launch a fresh child with the failure in the brief
   (same worktree, constraints, explicit model, and role) and the earlier run's result
   path, so it starts from what is already there. A failed or stopped run keeps its result
   and activity files.
5. **Review.** For a non-trivial change, one `reviewer` (with the matching specialist lens
   named in its task) reads the whole diff against the goal before you call it finished.
   Choose and pass an explicit model from the live list. Settle its findings yourself: fix
   via a child, or decline with a reason.
6. **Report.** A short summary for the user: what changed, where, how it was verified,
   what's left or uncertain, and which models did the work.

Stop and ask the user mid-run only for decisions that are theirs: product behaviour,
scope changes, anything destructive or outward-facing like pushing, posting or
transitioning tickets. Decide technical questions yourself and note them in the log.

## Progress log

For anything longer than a few pieces, keep `orchestrate-log.md` in the scratchpad
directory: the goal, the approved plan, each piece's status, decisions with a one-line
reason, and open questions. Update it as pieces finish. If the conversation gets
summarised, this file is how you pick up exactly where you were. Re-read it instead of
reconstructing state from memory.

## Keeping it efficient

- Parallelise anything independent. Waiting on one subagent at a time is the most common
  waste of wall-clock time.
- Don't re-read what a subagent already told you; trust its facts unless they're
  load-bearing, and then check just that one line.
- Keep the plan small. Three well-briefed pieces beat ten tiny ones, because every piece
  costs a brief, a report and a check.
- If the task turns out to be small (a single, obvious change), say so and hand the whole
  thing to one `worker` with an appropriate explicit model from the current live list
  instead of running the full flow.

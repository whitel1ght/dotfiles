---
description: Run a complex task as an orchestrator — you decide, cheaper subagents read and write the code
argument-hint: <task description, ticket key or plan path>
disable-model-invocation: true
---

# Orchestrate

Task: $ARGUMENTS

**You decide, brief and verify.** Never edit project files, even for small fixes:
writing code fills your context with detail and stops you orchestrating. Write only
briefs, shared context and the progress log in the scratchpad, plus heavy-route docs.

**Dispatch** via Claude Code's `Agent` or OpenCode's `task`. Use Explore for reads
and a matching specialist when available. For fixes, resume the original agent if possible.
Pass `model` every time: the cheapest capable live model, never inherited from your expensive session.
**Escalate** one tier after the same piece fails twice; include the failure in the brief.

## Briefs

Agents start without your context. Point every brief at one shared scratchpad file
with the plan, conventions and interfaces. Bound reports to keep your context small.

- **Goal:** what and why.
- **Where:** repo, exact paths, line ranges and required worktree.
- **Constraints:** project instructions and what not to touch.
- **Done when:** checkable behaviour and tests.
- **Report:** files changed, test results and blockers. Under 150 words, no diff.

## Flow

1. **Understand.** Send one or two cheap readers to map each repo. Ask specific
   questions and get paths and short excerpts. Verify load-bearing claims yourself.
   If trivial, say so and give the whole task to one implementer instead of the full flow.

   **Route.** Announce the route and why in one line. Default to lean (steps 2–6).
   **Heavy:** 2+ repos, a cross-service contract change or more than about five pieces.
   Follow `/Users/dmitry/projects/dotfiles/claude/orchestrate-heavy.md` for a shared contract.
   Contract repo first; pause for approval twice: spec, then plans. If superpowers is missing, say so and use lean.

2. **Plan.** Keep pieces few to limit handoffs. Show key decisions and a compact table
   (piece, owner, model, depends on, done when). **Wait for approval** — the one planned pause.
3. **Execute.** Create one worktree per implementation piece with
   `wt add <repo> <ticket-or-feature> [branch]` to isolate edits. Require work there.
   Dispatch independent pieces in parallel; pass only needed results to dependent pieces in order.
4. **Check.** Don't trust “done”. After each piece, read `git diff --stat`, spot-check
   risky changes and run tests yourself against the criteria. Delegate fixes with the failure.
5. **Review.** For non-trivial changes, have one cheaper reviewer check the whole diff
   against the goal for missed issues. Delegate fixes or decline findings with reasons.
6. **Report.** What changed, where, how verified, what's left or uncertain, and which models ran.

**Decisions.** Outside approvals, stop only for the user's calls: product behaviour,
scope, destructive or outward-facing actions (push, post, ticket transitions).
Decide technical questions yourself and log why.

**Progress.** Beyond a few pieces, update `orchestrate-log.md` in the scratchpad as
pieces finish: goal, approved plan, status, decisions and open questions. After
compaction, rebuild from the log and any ledgers, not memory.

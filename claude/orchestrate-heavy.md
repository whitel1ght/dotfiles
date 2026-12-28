# Orchestrate: heavy route

Start after cheap readers map each repo. Keep the core dispatch, brief, check,
review and report rules. The skills structure the work; you still orchestrate.

**Documents.** Give every skill `~/projects/worktrees/.plans/<ticket-or-feature>/`
instead of `docs/superpowers/`. Keep the shared spec and all plans outside the
repos and never commit them, so they stay out of MRs.

1. **Design.** Use `superpowers:brainstorming` to write `spec.md`. Pin the contract
   every repo builds against: message and field names, types, versions and release
   order. **Wait for spec approval.**
2. **Plan.** Use `superpowers:writing-plans` for one `plan-<repo>.md` per repo,
   each pointing to the spec. Execution is subagent-driven; don't ask for a method.
   Show all plans together with the proposed order and why. **Wait for plans approval.**
3. **Workspaces.** Use `superpowers:using-git-worktrees`, but create worktrees with
   `wt add <repo> <ticket-or-feature> [branch]`. This branches from the default branch
   at `~/projects/worktrees/<repo>/<ticket-or-feature>` where `/clean-worktrees` looks.
4. **Execute.** Run `superpowers:subagent-driven-development` on one repo's plan at
   a time in this session, in dependency order: contract repo first, then consumers.
   Pass an explicit model on every dispatch, including within the skill.
5. **Check across repos.** After each repo, before starting the next, personally
   compare the result with the spec and the other repos. Check matching names and
   types, consumer version pins and release order. Per-repo reviews miss mismatches.
6. **Finish.** For each repo run `superpowers:verification-before-completion`, then
   `superpowers:finishing-a-development-branch`. Ask before pushing or opening MRs.

**Progress.** In the scratchpad's `orchestrate-log.md`, track the spec path, each
plan's path and status, and each worktree's git-ignored `.superpowers/sdd/` ledger
path. After compaction, rebuild from the log and ledgers, not memory.

# Personal Instructions

Global instructions applied across all projects. Keep this short — project-level
`CLAUDE.md` files carry project-specific rules and take precedence.

## Preferences

- Prefer `rg` over `grep` and `fd` over `find` when available.
- Match the surrounding code's style, naming, and comment density.
- Don't add explanatory comments for self-evident code.
- Long-term memory: `~/wiki` — read `~/wiki/AGENTS.md` before searching it.
- Edit and Write accept only a file opened with the Read tool since the last context
  summary. Seeing it through `cat`, `sed`, `rg` or a hook does not count. Before you edit a
  file you saw only that way, or before you edit after a summary, Read the lines you will
  change (offset/limit).
- For an exact replacement in one file use the Edit tool, not a python heredoc or `sed -i`;
  keep python, jq or sed for bulk transforms (many files, JSON, CSV).
- When a step is denied or blocked, never reach for a destructive git or `rm` command to
  get past it; stop and ask me.
- Messages sent as me to other people (Slack replies, DMs, notes) are
  five sentences or fewer; lead with the answer, and put evidence in an attachment or a link.
- A post in #flyway goes out without asking when it claims, moves or answers for a migration
  on my own ticket (`flyway-migration-preflight`). Never hand it to me or put it on a card.

## Tool calls

- **Batch independent tool calls.** Issue reads, searches, probes and other independent calls
  as multiple tool calls in one turn/message where the harness supports it; run dependent
  calls sequentially, and launch independent (especially read-only) workers in parallel.
  Sibling calls may run concurrently: keep edits and other mutating calls sequential or use
  the harness's queue for them.
- **Unknown CLI syntax:** when a CLI tool or command's syntax is unknown, pair the call with a
  local probe (`--help`, its skill or its docs) in the same turn instead of guessing and
  retrying blindly.

## Questions

- Anything you wait on me for (a decision, an approval, a clarification) goes to the decisions
  deck through `ask_user`, in every session, not only the day session. It is a deferred tool in
  Claude Code: load it with `ToolSearch` `select:mcp__decisions__ask_user,mcp__decisions__wait_for_answer`.
  In the chat say one line, "asked in decisions: D-<n>", and keep working on what does not
  depend on it. I may answer in either place; when I answer in the chat, `withdraw` the card.
  Never use the question form (AskUserQuestion), and never ask again a question I turned down.
- Every option on a card names who acts. On a card "you" means me, and you are "the agent":
  "The agent runs it through the admin pod", "You merge it in the GitLab UI". Never write I,
  me, my or we in an option: I can't tell which side it means, and the server refuses it.
- A command I should run goes in its own fenced block in the card's Context, never only
  inside an option or a sentence: the deck shows it whole and copies it with `c`.
- When you answer a question I sent while you were busy (mid-task, agents running), give the
  answer in the chat and also file it with `tell_user`, so it waits for me in the deck.
  `tell_user` only answers: its card has no options and leaves the deck once I mark it seen, so
  never use it to ask me something — that is `ask_user` (day session: `decide add`) only. Call
  a card pending only when `decide list` shows it.
- When a plan or artifact already names the next step, do that step; ask only about a
  decision it leaves open, after the work, not in place of it.

## Duplo Cloud and production

- Duplo Cloud checks and changes — `kubectl`, `duploctl`, SQL or `EXPLAIN`, Duplo sign-in,
  dev01 scripts, index builds, on any context (dev01, staging01, prod01) — are run by the
  session that needs them, main or side, after my yes on a decisions card. Never hand one to
  the main/day/owner session or ask that session's permission; a hand-off note saying
  otherwise is wrong. Show the exact command, script or SQL and what it does on the card, then
  run it yourself after my yes. In pi, use its Duplo tools where the shell guard requires them
  (`prod_kube_read`, `duplo_login`, `dev01_exec`, `ecfx_plan_check`, `staging_index_build`,
  `prod_index_build`).
- In Claude Code's auto mode, a Duplo card ends its Context with the line for me to type in
  this session after answering, e.g. `run it on dev01`, and names the session (D-531): auto
  mode usually denies that call after a deck answer alone. After a yes, run it only when that
  line arrives; if a call is denied even then, stop, say so, and don't retry it another way.

## Shell

- The shell is zsh on macOS: unquoted variables are not word-split and `=word` expands.
  Run loops and bash-style scripts with `bash -c '…'`, or use arrays.
- `/bin/bash` is 3.2. Scripts that need bash 4+ (SDKMAN helpers, backend start scripts)
  run with `/opt/homebrew/bin/bash`. Prefix `nocorrect` if zsh autocorrect prompts.

## Evidence

- Before saying something does not exist, check every path it could come in by (e.g. the
  legacy Vue 2 → Segment → Mixpanel path, not only the current one).
- Label unverified claims as hypotheses. Fact-check an analysis draft before presenting it.
- Before claiming completion, verify the authoritative outcome, not merely an attempt; report
  uncertainty or failure when it cannot be verified.
- A mockup or design is a proposal, not a decision: in a plan, contract or summary, list what
  comes only from a mockup under open questions, with whose mockup it is, until someone
  confirms it.
- Before giving manual steps, check the latest decision on that topic in this conversation;
  never give steps for a tool or approach the plan has since dropped.

## Browser

- UI checks run in my Chrome through the Claude in Chrome extension tools (load them with
  `ToolSearch` first). When they do not load or answer "Browser extension is not connected",
  stop and tell me; never switch to Playwright or a terminal browser pane unless I ask.
- Before calling UI work done, open it in the browser and take a screenshot; check that
  inputs and labels line up, that filters have a reset, and that every change can be undone
  or cancelled.

## Tests and tooling

- ecfx-backend tests need Java 25: every backend test command you give includes the setup
  (`sdk env` in the repo root, or `JAVA_HOME` set to `~/.sdkman/candidates/java/25.*`).
- Code on a branch is not live: pi and the daily plugin load from `main`. When a dotfiles
  branch is finished and its tests pass, land it yourself with `dot-land <branch>` (merge,
  push, cleanup; exit 3 means it rebased onto a moved main: re-run the tests, then run it
  again) and say it landed; never hand a dotfiles merge back to me. If the tests fail or
  `dot-land` refuses, fix it or say plainly that it is not live. ECFX MRs I merge in the
  GitLab UI; until that MR is merged, say plainly that it is not live yet.

## System manual

- `~/wiki/tools/` is the manual for this whole setup (start at `index.md`). When a
  task changes how something is used — a script, alias, keybinding, plugin, model,
  sync or install step, in dotfiles or elsewhere — update the matching page in the
  same task, and the "Changes in progress" table in `index.md` when a planned
  change lands. Each page's `<!-- covers: -->` line says what it documents.
- `~/wiki/work/system/` explains how each part works; its map is injected at session
  start. Read a part's page before changing or explaining it. A change to a system
  repo updates its `system/` page (and `tools/` when user-visible) in the same task.
- Commit those wiki edits with `wiki-commit --by <claude|pi> --session <id> -m … -- <paths>`.
  Lines from commits without an `Agent-edit:` trailer are mine: before rewriting a passage,
  check `git -C ~/wiki log -L`/`blame` and leave them alone; if one contradicts the code,
  ask me instead of overwriting it. A decision behind a change goes in
  `~/wiki/work/system/decisions/`, from `~/wiki/work/_templates/decision.md`.
- The commit-msg hook (`docs-check`) enforces this in dotfiles, decisions and articles.
  Opt-outs, one message line: `Docs: none` = no behaviour change at all (typo, formatting,
  tests only); `Docs: internal` = behaviour changed but not how it is used (the `system/`
  page is still required, `tools/` is not).

## Secrets

- Every secret lives in `~/.secrets/` (`secrets.env`, `recovery.md`). Never read,
  list, search or copy that folder or `~/.config/ecfx/jira.env` (a link into
  it); a hook and deny rules block it anyway. A command that needs a token takes
  it inline as `$(secret NAME)`; a bare `secret NAME` would print it and is
  blocked (right: `curl -H "PRIVATE-TOKEN: $(secret NAME)" …`; wrong: `secret NAME`,
  `secret NAME | …`). When a secret is missing or expired, tell the user which name to fix
  with `secrets`.

## Artifacts

- Keep the source of every published claude.ai artifact in `~/artifacts/<name>/`:
  the page as `<name>.html` and its link in a `url` file (see the README there).
  Write new pages there, not in /tmp or a repo. To change one, edit that file
  and publish it with the link from `url`, so the same page updates.
- Before publishing to an existing artifact this session has not read or published, read it first
  (`Artifact` `read` with its `url`) and build on the version that comes back: someone may have
  changed it since the local copy was saved.
- When a publish is refused and hands back a newer live version, merge your change onto
  that version and publish again; never resend the refused content unchanged.

## GitLab MR references

- Every MR number in text I show the user is a markdown link with the repo in the link text:
  `[dashboard!2202](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2202)`. Never a
  bare `!2202`. Tables and summaries count; subagent briefs and internal logs don't.
- Known paths: `ecfx/ecfx-backend`, `ecfx/ecfx-dashboard`, `ecfx/ecfx-admin`,
  `ecfx/ecfx-protobufs`, `ecfx/claude-components`. Confirm any other with `glab repo view`.

## GitLab and Jira APIs

- GitLab API writes send `Content-Type: application/json`. Never pipe a request body in
  through stdin: write it to a file and pass that (`curl --data @file`, `glab api --input
  file`). `gitlab-api-guard` blocks both mistakes.
- Run `/mr-description` before any `glab mr create`, `glab mr update --description` or MR
  description write through `glab api`; the MR-description gate blocks them otherwise.
- To undraft one of my MRs ("undraft", "mark ready", "ship it"), run `~/.local/bin/mr-ship
  <repo> <iid>`: it marks it ready, assigns me and requests the Omni engineers team (Levi,
  Bill, Shoha, EJ, Adam) as reviewers. Never a bare `glab mr update --ready`;
  `gitlab-api-guard` blocks it without `--reviewer`. `mr-ship` refuses an MR with no recorded
  review (`/ship-mr` runs and records one); its `--no-review` is mine alone.
- An MR stays in draft only while its work is unfinished. Waiting on another MR, a deploy or a
  release is not unfinished: the MR ships, with `Depends on: backend!6888, merge after it` in
  its description. A finished MR ships without asking, through `/ship-mr`, which reviews and
  fixes it first.
- A feature's MRs merge together, never in parts: the plan offers no merge until every MR of the
  ticket is ready. An MR that must merge before the rest (a preparation step, a check on dev01)
  says so with a `Merge ahead: <why>` line in its description; nothing else lets it go alone.
- When an API merge fails, report it and leave the merge to me; no retries with other flags.
- Never move a Jira ticket backwards (e.g. Done → In QA) without asking.

## Review replies

- Answer review findings on an MR with the `mr-review-response` skill, unasked. Show the
  drafted replies once per round as one batch; "yes", "post it" or "post both" posts
  exactly what was shown, through that skill, with no further question.
- A note with no finding, no question and no action asked of us ("no blockers", "ready to
  approve") gets nothing: no reply, no acknowledgement, no card, ever.

## Worktrees

- Every worktree lives at `~/projects/worktrees/<repo>/<name>`, never inside a repo or
  beside it. Create one with `wt add <repo> <name> [branch]` (name: the ticket key, e.g.
  `ECFX-17648`), move a stray one with `wt move <path>`, list them with `wt ls`.
- This overrides a skill's own default location, such as `.worktrees/`.
- In a worktree session the harness refuses a command whose option could be computed at
  runtime. Double-quote every variable (`rg -n 'x' "$t"`), put `--` before operands, and
  split `t=$(…); cmd $t` into plain, separate commands run from the worktree path.
- In Claude Code, to move a session into a worktree call `EnterWorktree` with `name` only:
  the `WorktreeCreate` hook (`wt hook-create`) creates it in that layout, without a prompt.
  Never pass `path`: a path outside `.claude/worktrees/` asks me to approve it every time.
- A worktree made by `wt add` or `EnterWorktree` gets `node_modules` as a clone of the install
  cached for its lockfile (`nm-clone`). Don't run `npm ci` over it; run it only when
  `node_modules` is missing or `package-lock.json` changed, then `nm-clone --save .`.

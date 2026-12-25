# Run-day legacy diary evidence

Use only on a day without `~/wiki/diary/.agent/<date>.md` (or when `day-agent` exits 3). Use these rules instead of agent-file reads and writes. The playbook's checks, ownership, marker and queue rules still apply unless specifically overridden here. At triage get the repo from the MR links on the plan line.

Put evidence after the first ` · ` on the line: an MR link, `merged`, or `note: <why>`; for example `· MR dashboard!2240  [↗][dashboard!2240]` or `· blocked: <reason>`. A `me` item ticked on the user's word gets `· note: <what the user said>`. The old tick guard refuses `[X]` without an MR link, `merged` or `· note: <why>`.

Links are trailing refs: the label stays plain text, the `[↗]` ref ends the line, and the URL sits once in a `[<repo>!<iid>]: <url>` definition just above `<!-- start-day:end -->`. An inline `[<repo>!<iid>](<url>)` is also fine: `diary-links` converts it. After every diary edit run `diary-links` on today's diary file; no output means it is fine. This includes setting `[/]` at dispatch (`~/.local/bin/diary-links ~/wiki/diary/$(date +%F).md`). For inbox edits run `diary-links` before the `mv`.

## Reports and checks

- Review: tick `[X]` with `· review posted` or `· review posted, approved`; on post nothing use `· note: review not posted, user's call`. For a declined review round, mark `[!]` with `· note: review round declined by user` only if the user says to.
- Finished draft: keep `[/]` with `· progress: finished, shipping` through the ship step. When done, tick `[X]` with the MR suffix and link. A second failed check gets `[!]` with `· blocked: <reason>`.
- Keep the parent's own marker and evidence. When checking children in Keep busy, read the parent's `· progress:` suffix. Tick a done child `[X]` with ` · <evidence>`; mark an inapplicable child `[>]` with `· note: <why>`.

## Inbox and outages

- `done` replaces any existing `· with you:` / `· progress:` suffix. Tick `[X]` with `· MR <repo>!<iid>  [↗][<repo>!<iid>]` when `mr` is set, otherwise `· note: <summary clip>`.
- `progress`: append `· progress: <summary clip>` after `· with you: <KEY>` when the owner is external. Never downgrade `[X]`.
- `handback`: use `· handed back: <summary clip>`. If the worktree is gone and the branch cannot be found, use `[!]` with `· blocked: worktree is gone and the branch was not found`.
- For a service outage use `· blocked: <service> down` in place of the agent-file note, including when identifying parked items and handling `gave up` (missing lock or inbox message). On old state files a parked item may have `waiting=<service>`.
- Unplanned: `- [X] <key> <summary clip, 80 characters> · <evidence>` (omit a missing key; `[/]` for unfinished work). Use the same MR or note evidence as `done`, with the link definition above `<!-- start-day:end -->`.

## Sprint

Put **From the sprint** above the link definitions and append `(sprint: yours|unassigned)` to each line. On `Leave it`, use `[>]` with `· note: left in the sprint` instead of `[-]`. A passing report before `Take it` stays `[/]` with `· ready locally, waiting on Take it` (no tick, no retry).

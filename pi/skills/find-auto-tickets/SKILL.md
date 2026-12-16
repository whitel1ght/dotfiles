---
name: find-auto-tickets
description: >-
  Find ECFX Jira tickets in the current sprint and backlog that could be handled
  automatically by an agent: small bugfixes or tweaks to existing behavior, with
  no browser/UI testing, clear scope, and proof by unit or end-to-end tests.
  Use whenever the user asks for easy/small/automatable/agent-ready tickets,
  "what can Claude fix on its own", what to pick up next, a sprint or backlog
  sweep for candidates, or "find auto tickets". Read-only: lists and ranks
  candidates, never assigns, comments on, edits, or transitions tickets.
---

# Find Auto Tickets

Read-only Jira sweep for tickets the user could hand to an agent. The output is
a ranked short list with a reason for each candidate, not a list of every open
ticket. Never claim, assign, transition, comment on, or edit a ticket from this
skill; the user chooses what to work afterwards.

## What qualifies

A ticket is a **strong candidate** only when all of these hold:

- **Small:** one focused fix or tweak to existing behavior in one repo/area, a
  handful of files, no new product surface. Story points (when set) are 3 or
  less. Not a new feature, feature story, refactor programme, migration,
  integration, new processor, spike, audit, or compliance exercise.
- **Bugfix or slight tweak:** corrects existing behavior, retry/guard logic,
  copy/naming, parsing, caching, error handling, validation, or a review
  follow-up. It is not "add support for X" or a multi-step design.
- **No browser testing:** backend, core-rest, data, DMS/email/token/import
  logic, parsers, queues, jobs, scheduler or CLI code. Nothing whose proof is a
  UI flow, dashboard/admin page, template, CSS, form, button, modal, browser
  screenshot, or manual click-through.
- **Testable in the repo:** a unit, integration, or API end-to-end test can
  prove it with local or mocked dependencies. Concrete behavior, input/output,
  reproduction steps or acceptance criteria are present. No production-only
  verification, customer data, credential/secret access, Duplo/AWS/k8s/SSO
  action, external vendor login, or manual QA step is required.
- **Ready to start:** status is To-Do, unassigned or assigned to the user, and
  no open product/design question or decision is waiting on someone. An
  existing branch or MR does not make it in-progress here, but note it if the
  description says a fix branch already exists locally.

Treat a ticket as **possible, needs a look** when it mostly fits but one point
needs checking (for example the code path is unclear, an external call might
need a fake, or the description is stale). List the exact question to resolve.

Reject anything labeled `claude-cannot-address`, anything already labeled as an
Epic/Spike/Implementation/New Processor/Sub-task, and UI/frontend work. Also
reject tickets that are really customer operations or data cleanup (delete a
firm's case, rotate a shared credential, on-call rotation), or that explicitly
say a product owner/reviewer must decide whether the ticket stays open.

## Procedure

### 1. Run the prefilter

The helper is `scripts/find_auto_tickets` next to this `SKILL.md`. It is
read-only, uses `jira-api` for auth, paginates Jira search, filters obvious
non-candidates and ranks the rest by cheap signals.

Claude Code:
```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/find_auto_tickets"
```

pi:
```bash
python3 ~/.pi/agent/skills/find-auto-tickets/scripts/find_auto_tickets
```

Default scope is both current sprint and backlog (`To-Do`, unassigned or
assigned to the user, backlog updated in the last 90 days). Useful options:

```bash
# only the current sprint
python3 <skill-dir>/scripts/find_auto_tickets --scope sprint

# only backlog; use --days 0 for all dates (large and slow)
python3 <skill-dir>/scripts/find_auto_tickets --scope backlog --days 60

# show more / full descriptions
python3 <skill-dir>/scripts/find_auto_tickets --limit 0 --desc-limit 0
```

If `jira-api` is missing or Jira returns an authentication error, say so plainly
(the `JIRA_TOKEN` in `~/.secrets/secrets.env` may have expired) and stop. Never
read secrets or retry in a loop.

### 2. Verify finalists

The prefilter only uses metadata and keywords; it is a queue, not a verdict.
Open the full ticket for every candidate you intend to list:

```bash
jira-issue ECFX-12345 --fields summary,issuetype,status,priority,assignee,labels,components,description,comment,parent,issuelinks
```

Read the description and recent comments, not just the keyword snippet. Check
for an open question, a blocker, customer-specific manual work, a prod-only check,
or a "needs product decision" line hidden in the text. If the description names
code files and the repo is available, a quick read is allowed to confirm it is a
small local change, but do not start implementing. Keep the skill read-only.

Judge each finalist against the criteria above. Do not trust the script's score
as a pass; a detailed, long ticket can still be a large multi-repo refactor.

### 3. Report the list

Lead with the sweep counts, then list strong candidates first. Keep ticket
references as Jira links.

```markdown
Swept N current-sprint and M backlog To-Do tickets (prefilter left K; checked J).
Excluded before review: claude-cannot-address, epics/spikes, UI-only, etc.

### Strong candidates
- **[ECFX-20032](https://ecfxdev.atlassian.net/browse/ECFX-20032)** — <summary>
  (`Bug`, `Low`, current sprint, unassigned)
  - Why: one-paragraph reason it fits *small / existing behavior / no browser / unit or e2e testable*.
  - Tests: the concrete test level or existing spec area to extend.
  - Watch: any caveat (for example a fix branch already exists locally, or one provider path needs a mock).

### Worth a look
- **[ECFX-12345](...)** — <summary>
  - Why listed: ...
  - Question to resolve: ...
```

If nothing is strong, say so and show the possible ones with their questions. Do
not pad the list with UI, big-feature, infra/credential or customer-operations
tickets just to fill it. If the user asks for a narrower or exhaustiver sweep,
rerun with `--scope`, `--days`, `--limit`, or `--desc-limit`; do not silently
change the default scope.

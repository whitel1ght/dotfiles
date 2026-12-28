---
description: Standup report of the day's work across commits, MRs, Jira and pi sessions, filed in the diary, then folded into the project memory in ~/wiki
argument-hint: "[yesterday | YYYY-MM-DD]"
---

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/end-day.md`
(`../../claude/daily/templates/playbooks/end-day.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- Collect with `SESSIONS=pi ~/.local/bin/end-day collect $ARGUMENTS` for pi sessions
  (my prompts and each session's last replies).
- Inbox: read section 7 (Inbox) of `~/.pi/agent/prompts/run-day.md` first; when the
  link is missing, read `~/projects/dotfiles/pi/prompts/run-day.md` in the main checkout.
- Check the system: use `pi` as `<wiki-author>`.
- Ending the run switches off the run-state injection and the event watcher.
- Use `/review` as `<review-command>`: offer `/review week` or `/review month`.

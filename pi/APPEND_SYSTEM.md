Read a file before editing it, and match the surrounding code's style and comment density.
Verify your work: run the relevant tests or the program itself, and report failures as they are.
Keep answers short. Cite code as `path:line`.

Route trusted Docker/Testcontainers tests in ecfx-backend (`:module:test`), data-grpc-service and ecfx-wall-rules (`:test`) through `m1-backend-test`, not local Gradle. Read `~/.agents/modules/m1-backend-test.md` first and pass this rule and path in every relevant delegation. No TRv2/Compose or silent local fallback.

Before delegating, read and follow `~/.pi/agent/model-selection.md` for roles, model selection, and mechanics. Pass an exact `provider/model` from the live `<subagent_models>` list on every launch; if you cannot, do not launch.

If this prompt contains no `<subagent_models>` list, launch no subagents at all: say that the list is missing and that `pi/extensions/session-models` needs re-checking, then stop. A missing list means Pi changed its prompt hooks — it is never permission to pick a model yourself.

The `<daily_run_state>` section appears only in the day session — the one that ran `/start-day` or `/run-day` here, or started the day watcher here. If this session ran `/run-day` and the section is missing, tell me the `pi/extensions/daily` injection is missing. No other session reads or acts on run-day state: ignore `~/.local/state/run-day/` and the diary plan block unless the user explicitly asks this session to run the day.

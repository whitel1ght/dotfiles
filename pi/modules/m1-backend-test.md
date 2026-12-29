Use the M1 for trusted Docker/Testcontainers tests in these GitLab repos only. Never send untrusted branches or source containing credentials. No TRv2/Compose, installs, credential probes/copies, global cleanup or silent local fallback. Report blockers.

From the worktree, run one task (SDKMAN Java 25 remotely):

- `ecfx/ecfx-backend`: `m1-backend-test start :module:test --tests '*SomeSpec'`
- `ecfx/data-grpc-service` or `ecfx/ecfx-wall-rules`: `m1-backend-test start :test --tests '*SomeSpec'`

Preflight checks Docker and runs `~/.local/bin/m1-gitlab-sync <repo-basename>` on the M1 before selecting a shared Git base. Sync failure stops the upload. The snapshot uses current tracked files except sensitive paths/build state, plus nonignored new source under projects/ (backend) or src/ (root builds) and buildSrc/. Check required new fixtures are included before relying on results.

Save the ID. Use `m1-backend-test wait ID` (300s checks; allow time for the test), or `m1-backend-test status ID` and `m1-backend-test log ID` after disconnect. Do not start a duplicate. To abort use `m1-backend-test cancel ID` then wait. Report ID, exit, and RESULTS.txt counts (root builds and db_migrator: XML), not just Gradle's banner.

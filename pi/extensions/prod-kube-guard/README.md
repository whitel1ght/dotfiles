# prod-kube-guard (pi extension)

D-1712 owner-side production read path plus a separate standalone Duplo sign-in tool,
the approval-gated ECFX-20203 dashboard plan check, and the two approval-gated V1100
index builders, and the approval-gated dev01 Python exec.
`prod_kube_read({ resource })` accepts exactly `pods` or `deployments` and keeps the
existing read workflow. `duplo_login({ target })` accepts exactly `prod01`, `staging01`
or `dev01`.
`ecfx_plan_check({ target, largeFirm, smallFirm })` captures the reviewed ECFX-20203
EXPLAIN plans on exactly `prod01` or `staging01`. `staging_index_build({ action })` and
`prod_index_build({ action })` accept exactly `inspect`, `build` or `rollback` for their
fixed target. `dev01_exec({ script, readOnly? })` takes the exact Python source to be reviewed and
runs only on dev01; writes are allowed, while `readOnly: true` asks once per session and
runs later read-only scripts and retries without another card.
The read is owner-TUI-only; sign-in, the plan check, both index builders and dev exec
additionally require `hasUI` and reject nested calls. Other modes, subagents and codemode
cannot invoke them.

## Production read flow, unchanged

With no fallback:

1. Dry check: `<preflight> check prod01` (the helper only; no deck, no credentials printed).
2. If exit 3, one deck card for the exact fixed `<preflight> login prod01`; a human
   completes the browser sign-in.
3. Dry check again; a non-ready result stops.
4. A separate deck card for the exact fixed
   `<kubectl> --context prod01 --namespace duploservices-prod01 get <resource>`.
5. Only a completely captured, successful read stdout is returned, fenced and labelled as
   untrusted cluster data. Auth/check/read failure output is suppressed.

The tool exposes no argv, context, namespace, path, environment, or arbitrary resource.
One workflow may be in flight; session shutdown, switch, fork and the tool signal cancel it
and retire the card.

## Standalone browser sign-in

When the user requests Duplo sign-in, `duplo_login` files its own Decisions card with
the fixed target and exact argv, independent of a read. Only the exact option 1 answer
on that card within the four-minute lease runs one of these immutable commands:

```text
/opt/homebrew/bin/duploctl jit k8s --host https://duplo.cloud-prod.ecfxglobal.net/ --tenant prod01 --interactive
/opt/homebrew/bin/duploctl jit k8s --host https://duplo.cloud.ecfxglobal.net/ --tenant staging01 --interactive
/opt/homebrew/bin/duploctl jit k8s --host https://duplo.cloud.ecfxglobal.net/ --tenant dev01 --interactive
```

The host/tenant mapping comes from the team duploctl skill, not kubeconfig, model input,
or ambient Duplo variables. The process has a 180-second deadline, no shell or stdin,
and stdout/stderr go directly to the null device: no token or subprocess error is captured.
Only `HOME`, `TMPDIR`, and a fixed `PATH` are passed to it. Browser OAuth may be skipped
when duploctl uses cached authentication. Exit 0 means only the command exited successfully;
this tool does not inspect a credential or establish its validity. It does not call the
preflight helper, kubectl, or a database. Denial, cancellation, timeout, failure or a card
that could not be retired stops the request; do not retry through a shell or child.
The existing Decisions gate records an option, not the identity of the person answering.
An interrupted card filing can leave an unknown card; check the deck if filing fails or is
cancelled. A browser already opened may remain open after cancellation.

The dev01 addition is on branch `pi-dev01-exec`, not live, and has only been tested offline.
The existing `prod_kube_read` login still uses the preflight helper, whose kubeconfig exec
validation checks argument shape rather than pinning host and tenant; this new tool does not
change or validate that older path.

## dev01 Python exec (branch `pi-dev01-exec`, offline-tested only)

`dev01_exec` is an owner-interactive-TUI, `model-only` tool. The agent supplies
`{ script: string, readOnly?: boolean }`; it cannot choose the context, namespace, pod,
executable or env. The exact nonempty UTF-8 Python source is limited to 24 KiB and rejected
if it contains NUL, carriage returns, display/transport control characters or invalid
surrogate pairs. Line feeds and tabs are allowed. **Dev01 writes are allowed** for a
normal call; `readOnly: true` is for scripts that only read.

1. First use the separately approved `duplo_login({ target: "dev01" })` in this session.
   A successful exit records only an in-memory sign-in flag, not credential validity.
   Without it, dev exec refuses before filing a card; session shutdown, switch or fork
   clears it. Signing in to prod01 or staging01 does not satisfy this requirement.
2. A write request (`readOnly` absent or false) files one four-minute Decisions card naming
   the fixed context `dev01`, namespace `duploservices-dev01`, the `ecfx-admin` pod-prefix
   rule, SHA-256 and the **entire source verbatim** in a Markdown fence. The source is
   agent-proposed; review all of it and any intended writes. Do not put credentials in the
   script: the card and session may retain its contents. The deck records an option, not
   the answerer's identity. Only the exact option-1 answer on that card within the lease
   proceeds. The card must retire successfully before any discovery or exec. If filing
   fails or is cancelled, a card whose id was not returned could remain open; check the deck.
3. For read-only scripts, the first `readOnly: true` call files one session card that
   approves read-only dev01 scripts for this session. Its option 1 text says it runs
   read-only dev01 scripts in this session, not one exact command. After approval, later
   `readOnly: true` calls, including corrections and retries after a failed script, run
   without another card. Writes still need their own per-script card. Session shutdown,
   switch or fork clears this approval together with the sign-in.
4. Trusted code discovers running pods, selects the first sorted, fully ready `ecfx-admin`
   pod, rechecks the source and digest, and sends that source unchanged on stdin:

   ```text
   kubectl --context dev01 -n duploservices-dev01 exec -i <pod> -- env PYTHONPATH=/app PGOPTIONS='-c default_transaction_read_only=on' python -
   ```

   Read-only scripts add `PGOPTIONS=-c default_transaction_read_only=on` so PostgreSQL
   connections default to read-only transactions; this is a database guardrail, not a
   full filesystem/network sandbox.

   There is no preflight, automatic login or shell/child fallback. Discovery has a 20 s
   deadline and an 8 MiB capture cap; exec has a 600 s deadline and a shared 64 KiB
   stdout/stderr cap. Transport is `shell:false`, uses the fixed allowlisted environment,
   and kills the local process group on timeout, cancellation or overflow. Cancellation
   after launch cannot guarantee that remote work has stopped or undo writes already made.
5. Only a fully captured exit-0 run returns stdout, fenced and labelled untrusted dev01
   output. A failed run returns its classification (spawn failure, no exit code, or exit
   N) and, when no recognizable credential form matches anywhere in the combined
   stdout/stderr, a bounded 2,000-character tail of that combined output (so a Python
   traceback is diagnosable); otherwise the output stays suppressed. A failed run is
   never re-run automatically — a write script could otherwise execute twice. Credential
   detection is heuristic, **not a guarantee**: scripts must not print secrets. A refused
   card names its reason (not exactly option 1, deck wait failed, wrong card, duplicate
   card) instead of one conflated message. Denial, expiry, cancellation, no ready pod or
   failure stops the request; do not retry through bash or a child. The lexical shell
   guard remains unchanged and still blocks the dev01 exec shape from a model shell.

The tool has only fake-backed offline coverage; no real dev01 sign-in, kubectl, pod or
DB has been exercised. It is not landed or live.

## ECFX-20203 dashboard plan check (landed-pending-live-verification)

`ecfx_plan_check` (branch `pi-plan-checks`, offline-tested only) captures the reviewed
ECFX-20203 plan package. Inputs are exactly the target enum plus two verified positive
integer firm ids; the date windows are pinned constants from the reviewed package
(30-day `2026-12-02 → 2027-01-01`, 365-day `2026-01-01 → 2027-01-01`, all-time epoch
`1970-01-01 00:00:00+00`, UTC midnight). No SQL, argv, path, host or pod name is model input.

- The reviewed package is pinned byte-for-byte under `plan-check/sql/`
  (`prod01.sql`, `staging01.sql`, `documents.sql`, `hourly.sql`, `saved.sql`, `README.md`)
  and the read-only runner body under `plan-check/runner.py`; every file is bound by a
  sha256 constant and re-verified on each build. Nothing ever executes from `/tmp`.
- One distinct per-target Decisions card freezes a symbolic vector binding the target,
  both firm ids, the pinned windows and the exact digests of the generated script and
  every pinned source, before any remote action. Only the exact option-1 answer runs.
- Trusted extension code then runs kubectl internally, exactly like `prod_kube_read`:
  it discovers a running, fully ready `ecfx-admin` pod by prefix (first sorted name) in
  the fixed mapping `prod01 → context prod01 / duploservices-prod01`,
  `staging01 → context staging01 / duploservices-staging01`, and execs the decision-0028
  shape `kubectl --context <ctx> -n <ns> exec -i <pod> -- env PYTHONPATH=/app python -`
  with the generated script on stdin. No pod name is guessed.
- The script opens `BEGIN READ ONLY`, sets `statement_timeout 30s`, `lock_timeout 2s`,
  `idle_in_transaction_session_timeout 60s` and UTC, reports identity
  (`current_database`, server address/port, `version()`, `current_user`,
  `transaction_read_only`) for the owner to confirm — no expected DB name is assumed —
  and always rolls back. Plan values are bound through psycopg2 parameters, never
  composed into SQL.
- prod01 is estimates only (`EXPLAIN (COSTS TRUE)`); any ANALYZE is refused before
  connecting. staging01 runs `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` only after an
  in-execution catalog check that both private V1100 indexes on `private.court_envelope`
  are `indisvalid` AND `indisready` with the exact canonical INCLUDE definitions;
  otherwise it aborts before any plan.
- Only a fully captured successful run returns, fenced as untrusted database output
  with the identity block. Credentials, stderr and raw errors are suppressed; failures
  return fixed sentences (a statement failure carries only its SQLSTATE). A timeout is
  a finding, not a pass. Denial, cancellation, expiry, a missing ready pod, the index
  guard, or an unretirable card stops the request with no fallback.
- The exec child has a 540 s deadline (16 statements × 30 s plus overhead), discovery
  20 s, a 256 KiB shared output cap, `shell:false`, the same sanitized env as the read
  path, and a process-group kill on deadline/abort/overflow.

The shell and child shell guards are unchanged; `child-guard.ts` additionally refuses
the new tool name defensively. Live kubectl/DB verification has not run.

## ECFX-20203 V1100 index build (`staging_index_build`, `prod_index_build`)

Two tools share one pinned runner, `index-build/runner.py`, but each has a fixed target:
`staging_index_build` is `staging01` / `duploservices-staging01`; `prod_index_build` is
`prod01` / `duploservices-prod01`. Their only input is `action` (`inspect`, `build`,
`rollback`). No target, namespace, pod, path, argv or SQL is model input, and the
runner's DDL statements are literals — nothing is composed at runtime. The runner sha256
and every pinned SQL statement are re-verified before a card and again before exec.

Each action files one Decisions card that freezes the target, action, script and runner
digests, a `sql=` argv element carrying every pinned statement the action may execute,
verbatim (including the conditional transient-cleanup DROPs), and (for prod
build/rollback) the recorded identity. Only the exact option-1 answer runs the frozen
argv; a decline, expiry, cancellation or unretirable card stops with no fallback.

- Prod flow: a dry `prod-kube-preflight check prod01` runs first. Exit 3 for an expired
  or missing credential stages a separate login card for the fixed
  `prod-kube-preflight login prod01`, then the check repeats, and only then does the
  action card appear. A stale cached k8s credential stops as `check-login-stale` with
  no card (delete the stale `k8s-creds.json`, then log in). Staging keeps its
  prior-sign-in requirement, with no preflight in this workflow.
- Inspect first (prod only): `inspect` prints `IDENTITY {json}` with `current_database`,
  `inet_server_addr`, `current_user` and `version`, and the extension records it for the
  current session. Session shutdown, switch or fork drops that record, so a later
  `build` or `rollback` needs a fresh inspect in the new session. Without a recorded
  identity it is refused with a "run prod_index_build inspect first" message and no
  card. The identity travels as a frozen argv element and the runner stops with
  `STOP: identity-mismatch` when the live server differs.
- Replica lag: `inspect` reports whole seconds of the worst `pg_stat_replication`
  replay lag (empty → 0) and how many replicas report a NULL lag. `build` and `rollback`
  stop with `STOP: replica-lag-unknown` while any lag is unobservable, and with
  `STOP: replica-lag` above the pinned 60s ceiling, both before any DDL.
- Budgets: staging builds at 1800s per statement, prod at 3600s; swaps at 300s and
  locks at 5s everywhere. The exec deadline is 7,200,000 ms on staging and 14,400,000 ms
  on prod; discovery is 20s and the shared output cap 64 KiB.
- Rollback restores the true pre-V1100 definitions, not bare two-column keys: V1029's
  `(firm_id, created_at) INCLUDE (ecfx_jurisdiction_id, name, notice_date)` (indnatts 5)
  and V1042's `(firm_id, id) INCLUDE (case_id)` (indnatts 3). The resume-by-rename and
  leftover-drop recovery rules are unchanged.
- Each new index is built and verified (`indisvalid`, `indisready` and canonical INCLUDE
  shape) on its own, then its old index is dropped and the new one renamed into place
  before the next index is built; a stopped swap resumes with one rename. The
  transport discovers a running, fully ready `ecfx-admin` pod by prefix and execs
  `kubectl --context <target> -n <ns> exec -i <pod> -- env PYTHONPATH=/app python -`
  with the generated script on stdin.

Both tools are owner-TUI-only and `model-only`; `child-guard.ts` refuses both names
for subagents, and the owner `tool_call` hook blocks them outside the owner TUI or from
a nested call.

## Guards and coverage

- Owner `tool_call`: refuses the known `bash`/`bg_start` forms recognized by `guard.ts`
  (prod/default kubectl, preflight, duplo, pending deck mutations, every `kubectl exec`
  except the one shape below) and the tools outside the owner TUI.
- `child-guard.ts`: loaded explicitly by pi-sub as a child guard. It registers no tool and
  refuses the same known forms plus the owner tool names.
- This is a lexical guard for recognized direct invocations. It is **not** a shell parser
  and not a sandbox. Arbitrary wrappers, nested shells, other tools, MCP servers, and
  codemode are outside its promise. The owner tools use `exposure: "model-only"` so
  codemode scripts cannot call them.

### The one permitted production exec

Since D-1927, `guard.ts` also permits exactly this shape from a model shell:

```text
kubectl --context prod01 -n duploservices-prod01 exec -i <ecfx-admin…> -- \
  env PYTHONPATH=/app python - < script.py
```

The context must be `prod01`, the namespace `duploservices-prod01`, the pod name must
begin with `ecfx-admin`, `-i` is required, the command after `--` must be exactly
`env PYTHONPATH=/app python -`, and stdin must be redirected from one file. The values
are matched as written; `ALLOWED_KUBECTL_CONTEXTS` is unchanged (`dev01` for non-exec
reads). Every other exec stays refused: another context, namespace or pod, no `-i`,
no redirect or a heredoc, `python -c`, any extra argv, and any `duplo`/`duploctl`,
preflight or kubeconfig/credential override.

**The limit is real.** The guard cannot read the script. Once this shape is permitted,
that pod runs whatever python it is handed, with the pod's own credentials, and this
lexical check still cannot tell a read from a write. Read-only enforcement lives in the
script that is piped in (a `READ ONLY` transaction that is rolled back), not in this
guard; a deliberately hostile script is not caught here. Nested shells, wrappers,
variables and other harnesses remain outside the promise.

## Trusted local config

`config.ts` derives the installed paths from the local home directory:

- `~/.local/bin/prod-kube-preflight`
- `~/.local/bin/decide`
- `~/.docker/bin/kubectl`

For the existing production read, every child gets a fixed cwd, `shell:false`, no stdin
for operations, and the small allowlist `HOME`, `PATH`, `TMPDIR`, `KUBECONFIG`,
`PROD_KUBE_PREFLIGHT_CACHE`. Standalone sign-in uses the smaller environment above.

## Tests

```bash
npm test   # node --test --test-timeout=10000 *.test.ts
```

`integration.test.ts` drives the existing read adapters with fake children.
`duplo-login.test.ts` tests target isolation, gate decisions, cancellation, failure,
contexts and suppression with fakes, including an offline subprocess that prints dummy
output to verify the real spawn adapter discards it. `plan-check.test.ts` covers the
pinned digests, script generation, approval binding/tampering, target isolation, pod
discovery, prod ANALYZE refusal, the staging index guard, cancellation, timeout, output
suppression and firm-id validation with fake transports, plus offline python runs of the
generated script against a fake psycopg2 (no DB). `index-build.test.ts` covers both
index targets' vectors, budgets, identity and replica-lag guards, inspect-first gating,
the prod login preflight, the corrected rollback definitions, the shared gate dispatch
and offline python runs against the fake psycopg2. `dev-exec.test.ts` uses fake cards,
processes and streams to cover exact source/digest review, the fixed target and transport,
sign-in/session isolation, cancellation, caps, suppression and guard refusal. No test
invokes a real Duplo login,
cluster, database, credential, kubeconfig, cache, `decide`, `kubectl`, or preflight helper.

## Assumptions for review

- The helper contract is the updated one: `check prod01` exits 0 ready / 3 login required,
  and `login prod01` exits 0 signed in / 3 not completed; both use fixed diagnostics.
- The deck CLI returns the documented `answered: 1 — …` line from `decide wait`, and
  `withdraw`/`close` retire the idempotent card.
- The owner session is the interactive TUI; pi-sub children run with `--mode json` and load
  `child-guard.ts` explicitly.
- The existing production-read auth happens inside the fixed helper's browser sign-in;
  the standalone tool instead runs one of the three explicitly pinned Duplo vectors above.
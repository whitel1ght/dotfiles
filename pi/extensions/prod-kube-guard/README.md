# prod-kube-guard (pi extension)

D-1712 owner-side production read path plus a separate standalone Duplo sign-in tool.
`prod_kube_read({ resource })` accepts exactly `pods` or `deployments` and keeps the
existing read workflow. `duplo_login({ target })` accepts exactly `prod01` or `staging01`.
Both are owner-TUI-only model tools; sign-in additionally requires `hasUI` and rejects
nested calls. Other modes, subagents and codemode cannot invoke them.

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

This feature is on the `pi-duplo-login` branch, not live, and has only been tested offline.
The existing `prod_kube_read` login still uses the preflight helper, whose kubeconfig exec
validation checks argument shape rather than pinning host and tenant; this new tool does not
change or validate that older path.

## Guards and coverage

- Owner `tool_call`: refuses the known `bash`/`bg_start` forms recognized by `guard.ts`
  (prod/default kubectl, preflight, duplo, pending deck mutations, every `kubectl exec`
  except the one shape below) and the tools outside the owner TUI.
- `child-guard.ts`: loaded explicitly by pi-sub as a child guard. It registers no tool and
  refuses the same known forms plus both owner tool names.
- This is a lexical guard for recognized direct invocations. It is **not** a shell parser
  and not a sandbox. Arbitrary wrappers, nested shells, other tools, MCP servers, and
  codemode are outside its promise. Both tools use `exposure: "model-only"` so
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
output to verify the real spawn adapter discards it. No test invokes a real Duplo login,
cluster, database, credential, kubeconfig, cache, `decide`, `kubectl`, or preflight helper.

## Assumptions for review

- The helper contract is the updated one: `check prod01` exits 0 ready / 3 login required,
  and `login prod01` exits 0 signed in / 3 not completed; both use fixed diagnostics.
- The deck CLI returns the documented `answered: 1 — …` line from `decide wait`, and
  `withdraw`/`close` retire the idempotent card.
- The owner session is the interactive TUI; pi-sub children run with `--mode json` and load
  `child-guard.ts` explicitly.
- The existing production-read auth happens inside the fixed helper's browser sign-in;
  the standalone tool instead runs the two explicitly pinned Duplo vectors above.
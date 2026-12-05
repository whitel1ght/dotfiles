# prod-kube-guard (pi extension)

D-1712 owner-side production read path. The only model-facing tool is
`prod_kube_read({ resource })`, where `resource` is exactly `pods` or `deployments`.
It is registered only after `session_start` reports `ctx.mode === "tui"` in a non-subagent
process; `execute()` repeats that check. Other modes, subagents, and codemode get no
production execution.

Flow, with no fallback:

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

## Guards and coverage

- Owner `tool_call`: refuses the known `bash`/`bg_start` forms recognized by `guard.ts`
  (prod/default kubectl, preflight, duplo, pending deck mutations) and this tool outside the
  owner TUI.
- `child-guard.ts`: loaded explicitly by pi-sub as a child guard. It registers no tool and
  refuses the same known forms plus the owner tool name.
- This is a lexical guard for recognized direct invocations. It is **not** a shell parser
  and not a sandbox. Arbitrary wrappers, nested shells, other tools, MCP servers, and
  codemode are outside its promise. `prod_kube_read` uses `exposure: "model-only"` so
  codemode scripts cannot call it.

## Trusted local config

`config.ts` derives the installed paths from the local home directory:

- `~/.local/bin/prod-kube-preflight`
- `~/.local/bin/decide`
- `~/.docker/bin/kubectl`

Every child gets a fixed cwd, `shell:false`, no stdin for operations, and the small
allowlist `HOME`, `PATH`, `TMPDIR`, `KUBECONFIG`, `PROD_KUBE_PREFLIGHT_CACHE`.

## Tests

```bash
npm test   # node --test --test-timeout=10000 *.test.ts
```

`integration.test.ts` drives the real approval gate, operations adapter and deck adapter
with fake children only: no cluster, network, credentials, kubeconfig, cache, or real
`decide`/`kubectl`/helper call.

## Assumptions for review

- The helper contract is the updated one: `check prod01` exits 0 ready / 3 login required,
  and `login prod01` exits 0 signed in / 3 not completed; both use fixed diagnostics.
- The deck CLI returns the documented `answered: 1 — …` line from `decide wait`, and
  `withdraw`/`close` retire the idempotent card.
- The owner session is the interactive TUI; pi-sub children run with `--mode json` and load
  `child-guard.ts` explicitly.
- The effective production-context auth happens inside the fixed helper's browser sign-in,
  not in this extension.
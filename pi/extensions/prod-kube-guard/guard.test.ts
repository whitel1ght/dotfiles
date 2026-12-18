import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_KUBECTL_CONTEXTS,
  GUARDED_TOOL_NAMES,
  PERMITTED_PROD_EXEC,
  blockReason,
  checkCommand,
  type GuardOptions,
  type RefusalCode,
} from "./guard.ts";

function code(command: string, options?: GuardOptions): RefusalCode | null {
  return checkCommand(command, options)?.code ?? null;
}

function assertBlocked(command: string, expected: RefusalCode, options?: GuardOptions): void {
  assert.equal(code(command, options), expected, command);
}

function assertAllowed(command: string, options?: GuardOptions): void {
  assert.equal(code(command, options), null, command);
}

test("the public surface is narrow and explicit", () => {
  assert.deepEqual([...ALLOWED_KUBECTL_CONTEXTS], ["dev01"]);
  assert.deepEqual([...GUARDED_TOOL_NAMES], ["bash", "bg_start"]);
  assert.deepEqual(PERMITTED_PROD_EXEC, {
    context: "prod01",
    namespace: "duploservices-prod01",
    podPrefix: "ecfx-admin",
    argv: ["env", "PYTHONPATH=/app", "python", "-"],
  });
});

test("innocuous commands pass unchanged", () => {
  for (const command of [
    "git status --short",
    "ls -la",
    "echo hello",
    "grep -R TODO src",
    "printf '%s\\n' ok",
    "make test",
    "rg 'kubectl get pods' docs",
    "echo duploctl",
    "which kubectl",
    "command -v kubectl",
    "echo 'a; b && c'",
    'echo "a | b"',
    "echo \"$(date)\"",
    "   ",
    "",
  ]) {
    assertAllowed(command);
  }
});

test("explicit dev01 non-exec kubectl is the only permitted cluster read", () => {
  assertAllowed("kubectl --context dev01 get pods");
  assertAllowed("kubectl --context=dev01 get deployments");
  assertAllowed("kubectl --context 'dev01' get pods");
  assertAllowed('kubectl --context "dev01" get pods');
  assertAllowed("kubectl get pods --context dev01");
  assertAllowed("kubectl --context dev01 get pods -o wide");
  assertAllowed("/opt/homebrew/bin/kubectl --context dev01 get pods");
  assertAllowed("nohup kubectl --context dev01 get pods");
});

test("the one permitted production exec runs python on stdin from a file", () => {
  const prefix = "kubectl --context prod01 -n duploservices-prod01 exec -i";
  const tail = "-- env PYTHONPATH=/app python -";

  for (const command of [
    `${prefix} ecfx-admin-0 ${tail} < ./read.py`,
    `${prefix} ecfx-admin-0 ${tail} <./read.py`,
    `${prefix} ecfx-admin-0 ${tail} < '/tmp/read only.py'`,
    `kubectl --context=prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${tail} < ./read.py`,
    `kubectl --context prod01 --namespace duploservices-prod01 exec -i ecfx-admin-0 ${tail} < ./read.py`,
    `kubectl --context prod01 --namespace=duploservices-prod01 exec -i ecfx-admin-0 ${tail} < ./read.py`,
    `/opt/homebrew/bin/kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${tail} < ./read.py`,
    `nohup kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${tail} < ./read.py`,
    `kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin ${tail} < ./read.py`,
  ]) {
    assertAllowed(command);
  }
});

test("every other exec shape stays refused", () => {
  const goodPrefix = "kubectl --context prod01 -n duploservices-prod01 exec -i";
  const goodTail = "-- env PYTHONPATH=/app python -";

  const refused: readonly (readonly [string, RefusalCode])[] = [
    // context: other, absent, or ambiguous
    [`kubectl --context dev01 -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context staging01 -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    // namespace: other, absent, or ambiguous
    [`kubectl --context prod01 -n duploservices-dev01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 -n duploservices-prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    // pod: not an ecfx-admin pod
    [`${goodPrefix} ecfx-backend-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`${goodPrefix} admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    // exec flags: no -i, interactive tty, container selection
    [`kubectl --context prod01 -n duploservices-prod01 exec ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 -n duploservices-prod01 exec -it ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 -n duploservices-prod01 exec -t ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 -n duploservices-prod01 exec -i -c app ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    // stdin: no redirect, heredoc, or an extra redirect
    [`${goodPrefix} ecfx-admin-0 ${goodTail}`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 ${goodTail} <<'EOF'`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 ${goodTail} < ./a.py > ./b.txt`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 ${goodTail} < ./a.py < ./b.py`, "kubectl-exec"],
    // command: not the exact env PYTHONPATH=/app python -
    [`${goodPrefix} ecfx-admin-0 -- env PYTHONPATH=/app python -c 'print(1)' < ./read.py`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 -- env PYTHONPATH=/app python - extra < ./read.py`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 -- env PYTHONPATH=/app python3 - < ./read.py`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 -- env FOO=1 PYTHONPATH=/app python - < ./read.py`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 -- PYTHONPATH=/app python - < ./read.py`, "kubectl-exec"],
    [`${goodPrefix} ecfx-admin-0 -- bash - < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 env PYTHONPATH=/app python - < ./read.py`, "kubectl-exec"],
    [`kubectl --context prod01 -n duploservices-prod01 -- exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-exec"],
    // still refused everywhere else
    [`KUBECONFIG=/tmp/dev-config ${goodPrefix} ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-override"],
    [`kubectl --kubeconfig /tmp/dev-config --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-override"],
    [`kubectl -s https://example.invalid --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 ${goodTail} < ./read.py`, "kubectl-override"],
    [`${goodPrefix} ecfx-admin-0 -- env PYTHONPATH=/app python - < ./read.py; duploctl jit k8s`, "duplo"],
    [`${goodPrefix} ecfx-admin-0 -- env PYTHONPATH=/app python - < ./read.py; prod-kube-preflight check prod01`, "preflight"],
  ];

  for (const [command, expected] of refused) assertBlocked(command, expected);
});

test("an exec refusal names the risk without echoing the pod or path", () => {
  const refusal = checkCommand(
    "kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-backend-9 -- env PYTHONPATH=/app python - < /tmp/secret.py",
  );
  assert.ok(refusal);
  assert.match(refusal.message, /runs whatever python it is handed/);
  assert.match(refusal.message, /cannot tell a read from a write/);
  assert.equal(refusal.message.includes("ecfx-backend-9"), false);
  assert.equal(refusal.message.includes("/tmp/secret.py"), false);
});

test("prod01, default/ambiguous and unknown contexts are refused", () => {
  assertBlocked("kubectl --context prod01 get pods", "kubectl-prod");
  assertBlocked("kubectl --context=prod01 get pods", "kubectl-prod");
  assertBlocked("kubectl --context 'prod01' get pods", "kubectl-prod");
  assertBlocked("kubectl get pods", "kubectl-context");
  assertBlocked("kubectl --context dev01 --context prod01 get pods", "kubectl-context");
  assertBlocked("kubectl --context dev01 --context dev01 get pods", "kubectl-context");
  assertBlocked("kubectl --context staging01 get pods", "kubectl-context");
  assertBlocked("kubectl --context", "kubectl-context");
  assertBlocked("kubectl config view", "kubectl-context");
  assertBlocked("kubectl version", "kubectl-context");
});

test("kubectl config current-context and client version stay local-only", () => {
  assertAllowed("kubectl config current-context");
  assertAllowed("kubectl version --client");
  assertAllowed("kubectl version --client=true");
  assertAllowed("kubectl version --client --short");
  assertBlocked("kubectl config current-context --kubeconfig /tmp/dev-config", "kubectl-override");
});

test("kubeconfig and credential overrides are refused", () => {
  assertBlocked("kubectl --kubeconfig /tmp/dev-config --context dev01 get pods", "kubectl-override");
  assertBlocked("KUBECONFIG=/tmp/dev-config kubectl --context dev01 get pods", "kubectl-override");
  assertBlocked("env KUBECONFIG=/tmp/dev-config kubectl --context dev01 get pods", "kubectl-override");
  assertBlocked("kubectl --server https://example.invalid --context dev01 get pods", "kubectl-override");
  assertBlocked("kubectl --token REDACTED --context dev01 get pods", "kubectl-override");
});

test("exec is refused even on the permitted development context", () => {
  assertBlocked("kubectl --context dev01 -n duploservices-dev01 exec -i ecfx-admin-0 -- env PYTHONPATH=/app python - < ./script.py", "kubectl-exec");
  assertBlocked("kubectl --context dev01 exec -it pod -- sh", "kubectl-exec");
  assertBlocked("kubectl exec --context dev01 -it pod -- sh", "kubectl-exec");
  assertBlocked("kubectl --context dev01 -- exec -it pod -- sh", "kubectl-exec");
  assertBlocked("kubectl --context prod01 exec -it pod -- sh", "kubectl-exec");
});

test("the production preflight helper is never model-runnable", () => {
  assertBlocked("prod-kube-preflight check prod01", "preflight");
  assertBlocked("prod-kube-preflight login dev01", "preflight");
  assertBlocked("/Users/x/bin/prod-kube-preflight --help", "preflight");
  assertBlocked("sudo -n prod-kube-preflight check prod01", "preflight");
});

test("duplo and duploctl are refused by name and path", () => {
  assertBlocked("duploctl jit k8s --host https://example.invalid", "duplo");
  assertBlocked("duplo --help", "duplo");
  assertBlocked("/usr/local/bin/duploctl version", "duplo");
  assertBlocked("env FOO=bar duploctl jit k8s", "duplo");
});

test("path and wrapper forms still resolve to the denied program", () => {
  assertBlocked("/usr/local/bin/kubectl --context prod01 get pods", "kubectl-prod");
  assertBlocked("sudo -n kubectl --context prod01 get pods", "kubectl-prod");
  assertBlocked("sudo -u root kubectl --context prod01 get pods", "kubectl-prod");
  assertBlocked("env FOO=bar kubectl --context prod01 get pods", "kubectl-prod");
});

test("shell separators are evaluated command by command, not as one string", () => {
  assertAllowed("git status --short && ls -la");
  assertAllowed("git status && kubectl --context dev01 get pods");
  assertAllowed("kubectl --context dev01 get pods | grep Running");
  assertBlocked("git status; kubectl get pods", "kubectl-context");
  assertBlocked("echo safe || duploctl jit k8s", "duplo");
  assertBlocked("printf ok\nprod-kube-preflight check prod01", "preflight");
  assertBlocked("kubectl config current-context && kubectl --context prod01 get pods", "kubectl-prod");
  assertBlocked("kubectl --context dev01 get pods | kubectl get pods", "kubectl-context");
  assertBlocked("(kubectl --context prod01 get pods)", "kubectl-prod");
});

test("quoting does not turn an argument into a command", () => {
  assertAllowed('echo "kubectl get pods"');
  assertAllowed("printf '%s' 'duploctl jit k8s'");
  assertAllowed("echo 'kubectl --context prod01 get pods'");
});

test("decide queue mutations are refused only while a production card is pending", () => {
  for (const command of [
    "decide answer D-1 1",
    "decide tell D-1 yes",
    "decide reply D-1 on it",
    "decide withdraw D-1 stale",
    "decide close D-1",
    "./bin/decisions answer D-1 1",
    "/Users/x/.local/bin/decide close D-1",
  ]) {
    assertBlocked(command, "decide-pending", { productionCardPending: true });
    assertAllowed(command, { productionCardPending: false });
  }
});

test("normal deck reads stay available while a card is pending", () => {
  const pending = { productionCardPending: true } as const;
  for (const command of [
    "decide list --json",
    "decide show D-1",
    "decide add --key '' --source test",
    "decide wait D-1 --timeout 300",
    "decisions --help",
  ]) {
    assertAllowed(command, pending);
  }
});

test("a pending callback is consulted only for decide mutations and fails closed", () => {
  let calls = 0;
  const pending = () => {
    calls += 1;
    return true;
  };

  assertAllowed("git status", { productionCardPending: pending });
  assertAllowed("decide list", { productionCardPending: pending });
  assert.equal(calls, 0);

  assertBlocked("decide answer D-1 1", "decide-pending", { productionCardPending: pending });
  assert.equal(calls, 1);

  assertBlocked("decide answer D-1 1", "decide-pending", {
    productionCardPending: () => {
      throw new Error("unreadable");
    },
  });
});

test("blockReason looks only at the model bash and background-start tool surfaces", () => {
  const prod = "kubectl --context prod01 get pods";

  assert.match(blockReason("bash", { command: prod }) ?? "", /^Blocked: /);
  assert.match(blockReason("bg_start", { command: prod }) ?? "", /^Blocked: /);
  assert.equal(blockReason("read", { command: prod }), undefined);
  assert.equal(blockReason("user_bash", { command: prod }), undefined);
  assert.equal(blockReason("bash", null), undefined);
  assert.equal(blockReason("bash", {}), undefined);
  assert.equal(blockReason("bash", { command: 42 }), undefined);
  assert.equal(blockReason("bash", { command: "git status" }), undefined);

  assert.match(
    blockReason("bash", { command: "decide answer D-1 1" }, { productionCardPending: true }) ?? "",
    /^Blocked: /,
  );
});

test("returned messages are static and never echo commands, values or paths", () => {
  const cases: { command: string; forbidden: string[]; options?: GuardOptions }[] = [
    {
      command: "kubectl --context prod01 get pods",
      forbidden: ["prod01", "get pods", "kubectl --context"],
    },
    {
      command: "kubectl --context dev01 exec -it web-1 -- sh",
      forbidden: ["dev01", "-it", "web-1", "kubectl --context"],
    },
    {
      command: "kubectl --kubeconfig /tmp/dev-config --context dev01 get pods",
      forbidden: ["/tmp/dev-config", "dev01", "get pods"],
    },
    {
      command: "prod-kube-preflight login dev01",
      forbidden: ["login", "dev01", "prod-kube-preflight login"],
    },
    {
      command: "duploctl jit k8s --host https://example.invalid",
      forbidden: ["jit", "example.invalid", "duploctl jit"],
    },
    {
      command: "decide answer D-1 1",
      forbidden: ["D-1", "answer D-1"],
      options: { productionCardPending: true },
    },
  ];

  for (const { command, forbidden, options } of cases) {
    const refusal = checkCommand(command, options);
    assert.ok(refusal, command);
    assert.equal(typeof refusal.message, "string");
    for (const value of forbidden) {
      assert.equal(refusal.message.includes(value), false, `${command}: ${value}`);
    }
    assert.equal(refusal.message.includes(command), false, command);
  }
});
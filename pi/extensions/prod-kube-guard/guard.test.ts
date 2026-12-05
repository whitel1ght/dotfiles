import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_KUBECTL_CONTEXTS,
  GUARDED_TOOL_NAMES,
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
      command: "kubectl --context dev01 exec -it pod -- sh",
      forbidden: ["dev01", "-it", "pod", "kubectl --context"],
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
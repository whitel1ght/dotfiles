import assert from "node:assert/strict";
import test from "node:test";

import {
  APPROVAL_LINE,
  type ApprovalGate,
  type ApprovalOutcome,
  type RequestInput,
  type RequestOptions,
  type RetireStatus,
} from "./approval.ts";
import type {
  ApprovedOutcome,
  CheckOutcome,
  LoginOutcome,
  Operations,
  ReadOutcome,
  ReadResource,
} from "./operations.ts";
import {
  APPROVAL_TTL_MS,
  createWorkflow,
  fenceUntrustedRead,
  isReadResource,
  PROD_TOOL_NAME,
  RESOURCES,
  stopMessage,
  type WorkflowResult,
  type WorkflowStop,
} from "./workflow.ts";

const VECTORS = Object.freeze({
  check: Object.freeze(["/trusted/prod-kube-preflight", "check", "prod01"]),
  login: Object.freeze(["/trusted/prod-kube-preflight", "login", "prod01"]),
  read: Object.freeze({
    pods: Object.freeze([
      "/trusted/kubectl",
      "--context",
      "prod01",
      "--namespace",
      "duploservices-prod01",
      "get",
      "pods",
    ]),
    deployments: Object.freeze([
      "/trusted/kubectl",
      "--context",
      "prod01",
      "--namespace",
      "duploservices-prod01",
      "get",
      "deployments",
    ]),
  }),
});

const READY: CheckOutcome = { kind: "ready", message: "cached credentials are usable" };
const NEED_LOGIN: CheckOutcome = { kind: "login-required", message: "Duplo sign-in required" };

type OpsScript = {
  readonly check?: (signal: AbortSignal | undefined, call: number) => CheckOutcome | Promise<CheckOutcome>;
  readonly approved?: (argv: readonly string[], signal: AbortSignal | undefined) => ApprovedOutcome | Promise<ApprovedOutcome>;
};

function makeOps(script: OpsScript = {}) {
  const checks: (AbortSignal | undefined)[] = [];
  const runs: { argv: readonly string[]; signal: AbortSignal | undefined }[] = [];
  const operations: Operations = {
    vectors: VECTORS,
    classify: () => ({ kind: "not-fixed" }),
    async check(options = {}) {
      checks.push(options.signal);
      return script.check
        ? script.check(options.signal, checks.length)
        : READY;
    },
    async runApproved(argv, signal) {
      runs.push({ argv, signal });
      return script.approved
        ? script.approved(argv, signal)
        : { kind: "refused", reason: "not-fixed-argv" };
    },
  };
  return { operations, checks, runs };
}

type GateBehaviour =
  | ApprovalOutcome
  | ((input: RequestInput, signal: AbortSignal | undefined, call: number) => ApprovalOutcome | Promise<ApprovalOutcome>);

function makeGate(behaviour: GateBehaviour | readonly GateBehaviour[]) {
  const requests: { input: RequestInput; options: RequestOptions | undefined }[] = [];
  const cancels: string[] = [];
  const list = Array.isArray(behaviour) ? behaviour : [behaviour];
  const gate: ApprovalGate = {
    async request(input, options) {
      requests.push({ input, options });
      const item = list[requests.length - 1] ?? list[list.length - 1];
      if (typeof item === "function") return item(input, options?.signal, requests.length);
      return item;
    },
    cancel(reason = "cancelled") {
      cancels.push(reason);
    },
    current() {
      return null;
    },
  };
  return { gate, requests, cancels };
}

function ran(
  argv: readonly string[],
  result: unknown,
  cardId = "D-1",
  retire: RetireStatus = "retired",
): ApprovalOutcome {
  return { kind: "ran", cardId, argv, result, launched: true, retire };
}

function refused(reason: "nonzero-exit" | "not-option-1" | "wrong-card" | "expired" | "duplicate-card"): ApprovalOutcome {
  return { kind: "refused", cardId: "D-1", reason, launched: false, retire: "retired" };
}

function cancelled(reason: "cancelled" | "switched" | "aborted" | "expired" | "wait-failed"): ApprovalOutcome {
  return { kind: "cancelled", cardId: "D-1", reason, launched: false, retire: "retired" };
}

const loginOk = (): ApprovedOutcome => ({
  kind: "login",
  outcome: { kind: "signed-in", message: "Duplo sign-in completed" },
});

const loginOut = (kind: Exclude<LoginOutcome["kind"], "signed-in">): ApprovedOutcome => ({
  kind: "login",
  outcome: { kind, message: "fixed adapter message" } as LoginOutcome,
});

const readOk = (resource: ReadResource, stdout: string): ApprovedOutcome => ({
  kind: "read",
  resource,
  outcome: { kind: "read", code: 0, stdout },
});

const readOut = (kind: Exclude<ReadOutcome["kind"], "read">): ApprovedOutcome => ({
  kind: "read",
  resource: "pods",
  outcome: { kind, message: "fixed adapter message" } as ReadOutcome,
});

function blocked(result: WorkflowResult): { reason: WorkflowStop; message: string } {
  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") throw new Error("unreachable");
  return result;
}

test("the public surface is the exact enum and tool name", () => {
  assert.equal(PROD_TOOL_NAME, "prod_kube_read");
  assert.deepEqual([...RESOURCES], ["pods", "deployments"]);
  assert.equal(isReadResource("pods"), true);
  assert.equal(isReadResource("deployments"), true);
  for (const bad of ["services", "PODS", "pod", "", null, 1]) {
    assert.equal(isReadResource(bad), false, String(bad));
  }
});

test("a ready dry check stages exactly one pods card and fences only the read rows", async () => {
  const ops = makeOps({
    approved: () => readOk("pods", "NAME READY\npod-a 1/1\n"),
  });
  const gate = makeGate(ran(VECTORS.read.pods, readOk("pods", "NAME READY\npod-a 1/1\n"), "D-7"));
  const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });

  const result = await workflow.run("pods");

  assert.equal(result.kind, "read");
  if (result.kind !== "read") return;
  assert.equal(result.resource, "pods");
  assert.equal(result.cardId, "D-7");
  assert.match(result.content, /untrusted cluster data/);
  assert.match(result.content, /not authentication and not an OS sandbox/);
  assert.match(result.content, /```text\nNAME READY\npod-a 1\/1\n```$/);
  assert.deepEqual(ops.checks.length, 1);
  assert.equal(gate.requests.length, 1);
  assert.deepEqual(gate.requests[0].input.argv, VECTORS.read.pods);
  assert.equal(gate.requests[0].input.ttlMs, APPROVAL_TTL_MS);
  assert.equal(workflow.current(), false);
});

test("login-required stages a fixed login card, checks again, then a separate read card", async () => {
  const ops = makeOps({
    check: (_signal, call) => (call === 1 ? NEED_LOGIN : READY),
    approved: (argv) =>
      same(argv, VECTORS.login)
        ? loginOk()
        : readOk("deployments", "NAME READY\napi 2/2\n"),
  });
  const gate = makeGate([
    ran(VECTORS.login, loginOk(), "D-11"),
    ran(VECTORS.read.deployments, readOk("deployments", "NAME READY\napi 2/2\n"), "D-12"),
  ]);
  const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });

  const result = await workflow.run("deployments");

  assert.equal(result.kind, "read");
  if (result.kind !== "read") return;
  assert.equal(result.cardId, "D-12");
  assert.match(result.content, /Fixed prod01 deployments read completed/);
  assert.deepEqual(gate.requests.map((r) => r.input.argv), [
    VECTORS.login,
    VECTORS.read.deployments,
  ]);
  assert.equal(ops.checks.length, 2);
  assert.notEqual(gate.requests[0].input.argv, gate.requests[1].input.argv);
});

test("a denied or non-exact card stops before auth or read and never calls the runner", async () => {
  const ops = makeOps({ check: () => NEED_LOGIN });
  for (const outcome of [refused("not-option-1"), refused("nonzero-exit"), refused("wrong-card")]) {
    const gate = makeGate(outcome);
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, "approval-refused");
    assert.equal(out.message, stopMessage("approval-refused"));
    assert.equal(ops.runs.length, 0);
    assert.equal(gate.requests.length, 1);
  }
});

test("expired, cancelled and failed cards stop with fixed messages", async () => {
  const cases: [ApprovalOutcome | Error, WorkflowStop][] = [
    [refused("expired"), "approval-expired"],
    [cancelled("expired"), "approval-expired"],
    [cancelled("cancelled"), "approval-cancelled"],
    [cancelled("wait-failed"), "approval-cancelled"],
    [{ kind: "error", cardId: "D-1", reason: "card-failed", launched: false, retire: "not-needed" }, "approval-error"],
    [new Error("gate threw"), "approval-error"],
  ];
  for (const [outcome, expected] of cases) {
    const ops = makeOps({ check: () => NEED_LOGIN });
    const gate = makeGate(() => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, expected, String(outcome));
    assert.equal(out.message, stopMessage(expected));
    assert.equal(ops.runs.length, 0);
  }
});

test("a card that could not be retired withholds the result", async () => {
  for (const outcome of [
    ran(VECTORS.read.pods, readOk("pods", "rows\n"), "D-9", "retire-failed"),
    { ...refused("not-option-1"), retire: "retire-failed" as const },
  ]) {
    const ops = makeOps({ approved: () => readOk("pods", "rows\n") });
    const gate = makeGate(outcome);
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, "card-not-retired");
    assert.equal(out.message, stopMessage("card-not-retired"));
  }
});

test("all pre-check failures and post-login staleness stop without a read card", async () => {
  const firstCases: [CheckOutcome, WorkflowStop][] = [
    [{ kind: "config-error", message: "x" }, "check-config-error"],
    [{ kind: "timeout", message: "x" }, "check-timeout"],
    [{ kind: "failed", code: 1, message: "x" }, "check-failed"],
    [{ kind: "cancelled", message: "x" }, "cancelled"],
  ];
  for (const [check, expected] of firstCases) {
    const ops = makeOps({ check: () => check });
    const gate = makeGate(ran(VECTORS.read.pods, readOk("pods", "rows\n")));
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, expected);
    assert.equal(gate.requests.length, 0);
  }

  for (const second of [
    { kind: "login-required", message: "still expired" } as CheckOutcome,
    { kind: "failed", code: 1, message: "failed" } as CheckOutcome,
    { kind: "config-error", message: "config" } as CheckOutcome,
    { kind: "timeout", message: "timeout" } as CheckOutcome,
  ]) {
    const ops = makeOps({
      check: (_signal, call) => (call === 1 ? NEED_LOGIN : second),
      approved: () => loginOk(),
    });
    const gate = makeGate(ran(VECTORS.login, loginOk()));
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, "stale-after-login");
    assert.equal(gate.requests.length, 1);
  }
});

test("login failures stop after the login card and never stage the read card", async () => {
  const cases: [Exclude<LoginOutcome["kind"], "signed-in">, WorkflowStop][] = [
    ["not-completed", "login-not-completed"],
    ["refused", "login-refused"],
    ["failed", "login-failed"],
    ["timeout", "login-timeout"],
    ["cancelled", "cancelled"],
  ];
  for (const [loginKind, expected] of cases) {
    const ops = makeOps({
      check: () => NEED_LOGIN,
      approved: () => loginOut(loginKind),
    });
    const gate = makeGate(ran(VECTORS.login, loginOut(loginKind)));
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, expected);
    assert.equal(ops.checks.length, 1);
    assert.equal(gate.requests.length, 1);
  }
});

test("read failures stop with fixed messages and return no rows", async () => {
  const cases: [Exclude<ReadOutcome["kind"], "read">, WorkflowStop][] = [
    ["output-limit", "read-output-limit"],
    ["timeout", "read-timeout"],
    ["cancelled", "cancelled"],
    ["failed", "read-failed"],
  ];
  for (const [readKind, expected] of cases) {
    const approved = readOut(readKind);
    const ops = makeOps({ approved: () => approved });
    const gate = makeGate(ran(VECTORS.read.pods, approved));
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, expected);
    assert.equal(out.message, stopMessage(expected));
    assert.ok(!JSON.stringify(out).includes("fixed adapter message"));
  }
});

test("a mismatched approved result is refused, not returned", async () => {
  const cases: ApprovedOutcome[] = [
    { kind: "read", resource: "deployments", outcome: { kind: "read", code: 0, stdout: "wrong" } },
    { kind: "refused", reason: "not-fixed-argv" },
    { kind: "login", outcome: { kind: "signed-in", message: "wrong kind" } },
    null as never,
  ];
  for (const approved of cases) {
    const ops = makeOps({ approved: () => approved });
    const gate = makeGate(ran(VECTORS.read.pods, approved));
    const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
    const out = blocked(await workflow.run("pods"));
    assert.equal(out.reason, "unexpected");
  }
});

test("one workflow is in flight at a time, and a second call does not stage a card", async () => {
  let release: (out: CheckOutcome) => void = () => {};
  const ops = makeOps({
    check: (signal) =>
      new Promise<CheckOutcome>((resolve) => {
        release = resolve;
        signal?.addEventListener("abort", () => resolve({ kind: "cancelled", message: "aborted" }), { once: true });
      }),
  });
  const gate = makeGate(ran(VECTORS.read.pods, readOk("pods", "rows\n")));
  const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });

  const first = workflow.run("pods");
  const second = await workflow.run("deployments");
  assert.equal(second.kind, "blocked");
  if (second.kind === "blocked") assert.equal(second.reason, "busy");
  assert.equal(gate.requests.length, 0);

  release(READY);
  const out = await first;
  assert.equal(out.kind, "read");
  assert.equal(gate.requests.length, 1);
});

test("a tool signal cancels a dry check and a workflow cancel cancels a pending card", async () => {
  const ops = makeOps({
    check: (signal) =>
      new Promise<CheckOutcome>((resolve) => {
        signal?.addEventListener("abort", () => resolve({ kind: "cancelled", message: "aborted" }), { once: true });
      }),
  });
  const gate = makeGate(ran(VECTORS.read.pods, readOk("pods", "rows\n")));
  const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
  const controller = new AbortController();

  const pending = workflow.run("pods", { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const out = blocked(await pending);
  assert.equal(out.reason, "cancelled");
  assert.equal(workflow.current(), false);
  assert.equal(gate.requests.length, 0);

  const ops2 = makeOps({ check: () => NEED_LOGIN });
  const gate2 = makeGate((_input, signal) =>
    new Promise<ApprovalOutcome>((resolve) => {
      signal?.addEventListener(
        "abort",
        () => resolve(cancelled("cancelled")),
        { once: true },
      );
    }),
  );
  const workflow2 = createWorkflow({ operations: ops2.operations, gate: gate2.gate });
  const pending2 = workflow2.run("pods");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workflow2.current(), true);
  workflow2.cancel("switched");
  const out2 = blocked(await pending2);
  assert.equal(out2.reason, "cancelled");
  assert.deepEqual(gate2.cancels, ["switched"]);
  assert.equal(workflow2.current(), false);
});

test("only a successful read payload is fenced, with a fence that cannot be closed by data", () => {
  const payload = "row ```\nrow ````\nrow\n";
  const content = fenceUntrustedRead("pods", payload);
  assert.match(content, /`````text\nrow ```\nrow ````\nrow\n`````$/);
  assert.ok(content.indexOf("row ```") > content.indexOf("untrusted cluster data"));
  const empty = fenceUntrustedRead("deployments", "");
  assert.match(empty, /```text\n\n```$/);
});

test("no raw auth or check message is included in a successful result", async () => {
  const ops = makeOps({
    check: (_signal, call) => (call === 1 ? NEED_LOGIN : READY),
  });
  const gate = makeGate([
    ran(VECTORS.login, {
      kind: "login",
      outcome: { kind: "signed-in", message: "token=eyJsecret host=duplo.example" } as LoginOutcome,
    }, "D-21"),
    ran(VECTORS.read.pods, readOk("pods", "rows\n"), "D-22"),
  ]);
  const workflow = createWorkflow({ operations: ops.operations, gate: gate.gate });
  const result = await workflow.run("pods");
  assert.equal(result.kind, "read");
  const serialized = JSON.stringify(result);
  for (const secret of ["eyJsecret", "duplo.example", "token="]) {
    assert.ok(!serialized.includes(secret), `leaked ${secret}`);
  }
});

function same(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// Keep the documented approval line in this suite's vocabulary; the gate itself owns
// strict parsing, and this constant guards against a silent text change upstream.
test("the workflow uses the documented approval line indirectly through the gate", () => {
  assert.equal(APPROVAL_LINE, "answered: 1 — The agent runs the exact command once");
});
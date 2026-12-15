import assert from "node:assert/strict";
import test from "node:test";

import {
  APPROVAL_LINE,
  type ApprovalGate,
  type ApprovalOutcome,
  type FrozenRequest,
  type RequestInput,
} from "./approval.ts";
import childGuard, { CHILD_BLOCK_MESSAGE } from "./child-guard.ts";
import type { ExtensionApi, ToolCallDecision, ToolDefinition } from "./host.ts";
import prodKubeGuard, {
  BAD_RESOURCE_MESSAGE,
  OWNER_ONLY_MESSAGE,
  registerProdKubeGuard,
} from "./index.ts";
import { INDEX_BUILD_TOOL_NAME, PROD_INDEX_BUILD_TOOL_NAME } from "./index-build.ts";
import type { ApprovedOutcome, CheckOutcome, Operations } from "./operations.ts";
import { PROD_TOOL_NAME, RESOURCES } from "./workflow.ts";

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

const readOk = (stdout = "NAME READY\npod-a 1/1\n"): ApprovedOutcome => ({
  kind: "read",
  resource: "pods",
  outcome: { kind: "read", code: 0, stdout },
});

function ran(argv: readonly string[], result: unknown): ApprovalOutcome {
  return { kind: "ran", cardId: "D-9001", argv, result, launched: true, retire: "retired" };
}

function makeOps(options: {
  check?: (signal: AbortSignal | undefined) => CheckOutcome | Promise<CheckOutcome>;
} = {}) {
  const checks: (AbortSignal | undefined)[] = [];
  const operations: Operations = {
    vectors: VECTORS,
    classify: () => ({ kind: "not-fixed" }),
    async check(opts = {}) {
      checks.push(opts.signal);
      return options.check ? options.check(opts.signal) : READY;
    },
    async runApproved() {
      return { kind: "refused", reason: "not-fixed-argv" };
    },
  };
  return { operations, checks };
}

function makeGate(options: {
  request?: (input: RequestInput, signal: AbortSignal | undefined) => ApprovalOutcome | Promise<ApprovalOutcome>;
} = {}) {
  const requests: RequestInput[] = [];
  const cancels: string[] = [];
  let pending = false;
  const gate: ApprovalGate = {
    async request(input, opts) {
      requests.push(input);
      return options.request
        ? options.request(input, opts?.signal)
        : ran(VECTORS.read.pods, readOk());
    },
    cancel(reason = "cancelled") {
      cancels.push(reason);
    },
    current() {
      return pending ? ({} as FrozenRequest) : null;
    },
  };
  return {
    gate,
    requests,
    cancels,
    setPending(value: boolean) {
      pending = value;
    },
  };
}

type Handler = (...args: never[]) => unknown;

function stubPi() {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, Handler[]> = {};
  const active = new Set<string>();
  const pi: ExtensionApi = {
    on(event: string, handler: Handler) {
      (handlers[event] ??= []).push(handler);
      return () => {};
    },
    registerTool(tool) {
      tools.push(tool);
      active.add(tool.name);
    },
    getActiveTools: () => [...active],
    setActiveTools(names) {
      active.clear();
      for (const name of names) active.add(name);
    },
  } as ExtensionApi;
  return {
    pi,
    tools,
    handlers,
    active,
    invoke(event: string, ...args: unknown[]): unknown {
      for (const handler of handlers[event] ?? []) {
        const result = (handler as (...values: unknown[]) => unknown)(...args);
        if (result !== undefined) return result;
      }
      return undefined;
    },
  };
}

function decision(value: unknown): ToolCallDecision | undefined {
  if (value === undefined) return undefined;
  assert.equal(typeof value, "object");
  return value as ToolCallDecision;
}

/** The ambient test process may itself be a pi-sub child; owner tests must not be. */
function clearSubagentEnv(): () => void {
  const saved = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  return () => {
    if (saved === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = saved;
  };
}

test("owner TUI registers exactly one model-only tool with the exact resource enum", () => {
  const restore = clearSubagentEnv();
  try {
  const harness = stubPi();
  const ops = makeOps();
  const gate = makeGate();
  registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });

  harness.invoke("session_start", {}, { mode: "tui" });

  assert.equal(harness.tools.length, 1);
  const tool = harness.tools[0];
  assert.equal(tool.name, PROD_TOOL_NAME);
  assert.equal(tool.exposure, "model-only");
  assert.equal(tool.executionMode, "sequential");
  assert.deepEqual((tool.parameters as any).properties.resource.enum, [...RESOURCES]);
  assert.equal((tool.parameters as any).properties.resource.type, "string");
  assert.equal((tool.parameters as any).additionalProperties, false);
  assert.ok(harness.active.has(PROD_TOOL_NAME));
  assert.ok(tool.promptGuidelines?.some((line) => line.includes("prod_kube_read")));

  // A second session_start does not duplicate the registration.
  harness.invoke("session_start", {}, { mode: "tui" });
  assert.equal(harness.tools.length, 1);
  } finally {
    restore();
  }
});

test("json, print, rpc and subagent sessions never register the tool", () => {
  for (const mode of ["json", "print", "rpc"]) {
    const harness = stubPi();
    const ops = makeOps();
    const gate = makeGate();
    registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });
    harness.invoke("session_start", {}, { mode });
    assert.equal(harness.tools.length, 0, mode);
  }

  const saved = process.env.PI_SUBAGENT;
  process.env.PI_SUBAGENT = "1";
  try {
    const harness = stubPi();
    const ops = makeOps();
    const gate = makeGate();
    registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });
    harness.invoke("session_start", {}, { mode: "tui" });
    assert.equal(harness.tools.length, 0);

    // The real default factory also exits before creating adapters.
    const direct = stubPi();
    prodKubeGuard(direct.pi);
    assert.equal(direct.tools.length, 0);
    assert.deepEqual(Object.keys(direct.handlers), []);
  } finally {
    if (saved === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = saved;
  }
});

test("the owner guard blocks known production shell forms and allows the fixed tool", () => {
  const restore = clearSubagentEnv();
  try {
  const harness = stubPi();
  const ops = makeOps();
  const gate = makeGate();
  registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });
  harness.invoke("session_start", {}, { mode: "tui" });

  const blocked = (toolName: string, input: Record<string, unknown>, mode = "tui") =>
    decision(harness.invoke("tool_call", { toolName, input }, { mode }));

  for (const command of [
    "kubectl --context prod01 get pods",
    "prod-kube-preflight check prod01",
    "duploctl jit k8s --interactive",
    "sudo kubectl --context prod01 get pods",
  ]) {
    const out = blocked("bash", { command });
    assert.equal(out?.block, true, command);
    assert.ok(out?.reason.length);
  }
  assert.equal(blocked("bash", { command: "git status --short" }), undefined);
  assert.equal(blocked("bash", { command: "kubectl --context dev01 get pods" }), undefined);
  assert.equal(
    blocked("bash", {
      command:
        "kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 -- env PYTHONPATH=/app python - < ./read.py",
    }),
    undefined,
  );
  assert.equal(blocked(PROD_TOOL_NAME, { resource: "pods" }), undefined);
  assert.equal(decision(blocked(PROD_TOOL_NAME, { resource: "pods" }, "json"))?.block, true);
  for (const name of [INDEX_BUILD_TOOL_NAME, PROD_INDEX_BUILD_TOOL_NAME]) {
    assert.equal(decision(harness.invoke("tool_call", { toolName: name, input: { action: "inspect" } }, { mode: "tui", hasUI: true })), undefined, name);
    assert.equal(decision(blocked(name, { action: "inspect" }, "json"))?.block, true, name);
  }
  } finally {
    restore();
  }
});

test("the owner guard registers both index tools and blocks them outside the owner TUI", () => {
  const restore = clearSubagentEnv();
  try {
    const harness = stubPi();
    const ops = makeOps();
    const gate = makeGate();
    registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });
    harness.invoke("session_start", {}, { mode: "tui", hasUI: true });

    const staging = harness.tools.find((tool) => tool.name === INDEX_BUILD_TOOL_NAME);
    const prod = harness.tools.find((tool) => tool.name === PROD_INDEX_BUILD_TOOL_NAME);
    assert.ok(staging);
    assert.ok(prod);
    for (const tool of [staging!, prod!]) {
      assert.equal(tool.exposure, "model-only");
      assert.equal(tool.executionMode, "sequential");
      const params = tool.parameters as any;
      assert.equal(params.additionalProperties, false);
      assert.deepEqual(params.required, ["action"]);
      assert.deepEqual(params.properties.action.enum, ["inspect", "build", "rollback"]);
    }

    // A non-owner session_start strips both index tools from the active set.
    harness.invoke("session_start", {}, { mode: "json" });
    assert.equal(harness.active.has(INDEX_BUILD_TOOL_NAME), false);
    assert.equal(harness.active.has(PROD_INDEX_BUILD_TOOL_NAME), false);
    assert.equal(harness.active.has(PROD_TOOL_NAME), false);
  } finally {
    restore();
  }
});

test("the owner guard treats decide mutations as blocked only while a card is pending", () => {
  const restore = clearSubagentEnv();
  try {
  const harness = stubPi();
  const ops = makeOps();
  const gate = makeGate();
  registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });
  harness.invoke("session_start", {}, { mode: "tui" });

  const call = () =>
    decision(
      harness.invoke(
        "tool_call",
        { toolName: "bash", input: { command: "decide answer D-1 1" } },
        { mode: "tui" },
      ),
    );

  assert.equal(call(), undefined);
  gate.setPending(true);
  assert.equal(call()?.block, true);
  gate.setPending(false);
  assert.equal(call(), undefined);
  } finally {
    restore();
  }
});

test("the registered tool returns a fenced read only in the owner TUI", async () => {
  const restore = clearSubagentEnv();
  try {
  const harness = stubPi();
  const ops = makeOps();
  const gate = makeGate();
  registerProdKubeGuard(harness.pi, { operations: ops.operations, gate: gate.gate });
  harness.invoke("session_start", {}, { mode: "tui" });
  const tool = harness.tools[0];

  const result = await tool.execute("call-1", { resource: "pods" }, undefined, undefined, {
    mode: "tui",
  });
  assert.equal(result.isError, undefined);
  assert.equal((result.details as any).kind, "read");
  assert.match(result.content[0].text, /```text\nNAME READY\npod-a 1\/1\n```$/);

  const before = ops.checks.length;
  const refused = await tool.execute("call-2", { resource: "pods" }, undefined, undefined, {
    mode: "json",
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, OWNER_ONLY_MESSAGE);
  assert.equal(ops.checks.length, before);

  const bad = await tool.execute("call-3", { resource: "services" }, undefined, undefined, {
    mode: "tui",
  });
  assert.equal(bad.isError, true);
  assert.equal(bad.content[0].text, BAD_RESOURCE_MESSAGE);
  assert.equal(ops.checks.length, before);
  } finally {
    restore();
  }
});

test("session shutdown, switch and fork cancel an in-flight workflow", async () => {
  const cases: { event: string; reason: string }[] = [
    { event: "session_shutdown", reason: "cancelled" },
    { event: "session_before_switch", reason: "switched" },
    { event: "session_before_fork", reason: "switched" },
  ];

  for (const item of cases) {
    const harness = stubPi();
    const ops = makeOps({
      check: (signal) =>
        new Promise<CheckOutcome>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ kind: "cancelled", message: "aborted" }),
            { once: true },
          );
        }),
    });
    const gate = makeGate();
    const registration = registerProdKubeGuard(harness.pi, {
      operations: ops.operations,
      gate: gate.gate,
    });
    harness.invoke("session_start", {}, { mode: "tui" });

    const pending = registration.workflow.run("pods");
    await waitFor(() => ops.checks.length === 1);
    harness.invoke(item.event);

    const result = await pending;
    assert.equal(result.kind, "blocked", item.event);
    if (result.kind !== "blocked") continue;
    assert.equal(result.reason, "cancelled", item.event);
    assert.deepEqual(gate.cancels, [item.reason], item.event);
    assert.equal(registration.workflow.current(), false, item.event);
  }
});

test("the child guard registers no tool and blocks known forms, decide mutations and the owner tool", () => {
  const harness = stubPi();
  childGuard(harness.pi);

  assert.equal(harness.tools.length, 0);
  assert.equal(harness.handlers.session_start, undefined);

  const call = (toolName: string, input: Record<string, unknown>) =>
    decision(harness.invoke("tool_call", { toolName, input }, { mode: "json" }));

  // A nested call to the owner tool would still pass through tool_call, so the child
  // guard refuses it even if some other loadout made it visible.
  assert.equal(call(PROD_TOOL_NAME, { resource: "pods" })?.reason, CHILD_BLOCK_MESSAGE);
  for (const name of [INDEX_BUILD_TOOL_NAME, PROD_INDEX_BUILD_TOOL_NAME]) {
    assert.equal(call(name, { action: "build" })?.reason, CHILD_BLOCK_MESSAGE, name);
  }
  for (const command of [
    "kubectl --context prod01 get pods",
    "prod-kube-preflight login prod01",
    "duploctl jit k8s --interactive",
    "decide answer D-1 1",
  ]) {
    assert.equal(call("bash", { command })?.block, true, command);
  }
  assert.equal(call("bash", { command: "git status --short" }), undefined);
  assert.equal(
    call("bash", {
      command:
        "kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 -- env PYTHONPATH=/app python - < ./read.py",
    }),
    undefined,
  );
});

async function waitFor(ok: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ok()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(ok(), "timed out waiting for the expected call");
}

test("the approval line text remains the documented one", () => {
  assert.equal(APPROVAL_LINE, "answered: 1 — The agent runs the exact command once");
});
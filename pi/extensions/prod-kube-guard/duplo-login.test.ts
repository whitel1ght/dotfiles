import assert from "node:assert/strict";
import test from "node:test";

import { APPROVAL_LINE, ApprovalError, createApprovalGate, freezeRequest, type ApprovalGate, type Card } from "./approval.ts";
import childGuard, { CHILD_BLOCK_MESSAGE } from "./child-guard.ts";
import {
  createLoginRunner, createLoginWorkflow, DUPLO_LOGIN_DEADLINE_MS, DUPLO_LOGIN_TOOL_NAME,
  LOGIN_VECTORS, matchLoginVector, nodeLoginSpawn, type LoginSpawn, type LoginSpawnSpec,
} from "./duplo-login.ts";
import type { DecideAdapter } from "./deck.ts";
import type { ExtensionApi, ToolDefinition } from "./host.ts";
import { createGuardGate, registerProdKubeGuard } from "./index.ts";
import type { Operations } from "./operations.ts";

const CONFIG = { home: "/trusted/home", tmp: "/trusted/tmp" };
const GOOD = `${APPROVAL_LINE}\n`;
let nextId = 30000;

function fakeRunner(options: { code?: number | null; signal?: string | null; hang?: boolean; throws?: boolean; timerThrows?: boolean } = {}) {
  const specs: LoginSpawnSpec[] = [];
  const timers: { ms: number; fn: () => void }[] = [];
  let kills = 0;
  const spawn: LoginSpawn = (spec) => {
    specs.push(spec);
    if (options.throws) throw new Error("token=spawn-secret");
    const exited = options.hang ? new Promise<never>(() => {}) : Promise.resolve({ code: options.code === undefined ? 0 : options.code, signal: options.signal ?? null });
    return { exited, kill() { kills++; } };
  };
  const runner = createLoginRunner(CONFIG, {
    spawn,
    setTimer(ms, fn) {
      if (options.timerThrows) throw new Error("token=timer-secret");
      timers.push({ ms, fn });
      return () => {};
    },
  });
  return { runner, specs, timers, kills: () => kills };
}

function gated(options: {
  line?: string;
  wait?: (id: string, signal: AbortSignal) => Promise<{ cardId: string; code: number; stdout: string }>;
  code?: number | null;
  signal?: string | null;
  hang?: boolean;
  throws?: boolean;
  timerThrows?: boolean;
  retireThrows?: boolean;
} = {}) {
  const fake = fakeRunner(options);
  const cards: Card[] = [];
  const retired: { id: string; reason: string }[] = [];
  const gate = createApprovalGate({
    now: () => 10_000,
    async fileCard(card) { cards.push(card); return { id: `D-${++nextId}` }; },
    wait: options.wait ?? (async (cardId) => ({ cardId, code: 0, stdout: options.line ?? GOOD })),
    async retire(id, reason) { retired.push({ id, reason }); if (options.retireThrows) throw new Error("token=retire-secret"); },
    run: (argv, signal) => fake.runner.runApproved(argv, signal),
  });
  return { ...fake, cards, retired, gate, workflow: createLoginWorkflow(gate) };
}

async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("timed out waiting for fake");
}

test("only the immutable team-skill targets produce the three exact login vectors", () => {
  assert.deepEqual(LOGIN_VECTORS, {
    prod01: ["/opt/homebrew/bin/duploctl", "jit", "k8s", "--host", "https://duplo.cloud-prod.ecfxglobal.net/", "--tenant", "prod01", "--interactive"],
    staging01: ["/opt/homebrew/bin/duploctl", "jit", "k8s", "--host", "https://duplo.cloud.ecfxglobal.net/", "--tenant", "staging01", "--interactive"],
    dev01: ["/opt/homebrew/bin/duploctl", "jit", "k8s", "--host", "https://duplo.cloud.ecfxglobal.net/", "--tenant", "dev01", "--interactive"],
  });
  assert.ok(Object.isFrozen(LOGIN_VECTORS));
  for (const target of ["prod01", "staging01", "dev01"] as const) {
    assert.ok(Object.isFrozen(LOGIN_VECTORS[target]));
    assert.equal(matchLoginVector([...LOGIN_VECTORS[target]]), target);
    assert.throws(() => { (LOGIN_VECTORS[target] as string[])[4] = "https://attacker.invalid/"; });
  }
  const sparse = [...LOGIN_VECTORS.prod01];
  delete sparse[4];
  for (const bad of [
    sparse,
    [...LOGIN_VECTORS.prod01, "--tenant-id", "other"],
    LOGIN_VECTORS.prod01.map((v) => v === "prod01" ? "staging01" : v),
    LOGIN_VECTORS.staging01.map((v) => v.includes("duplo.cloud.") ? "https://attacker.invalid/" : v),
    LOGIN_VECTORS.dev01.map((v) => v === "dev01" ? "prod01" : v),
    ["duploctl", ...LOGIN_VECTORS.prod01.slice(1)],
    ["/trusted/prod-kube-preflight", "login", "prod01"],
  ]) assert.equal(matchLoginVector(bad), null);
});

test("the target-specific card question is frozen and invalid questions fail closed", () => {
  const base = { argv: LOGIN_VECTORS.prod01, ttlMs: 1_000 };
  assert.equal(freezeRequest(base, 0, 1).card.question, "Run this exact command once?");
  const req = freezeRequest({ ...base, question: "Start Duplo browser sign-in for prod01?" }, 0, 1);
  assert.equal(req.card.question, "Start Duplo browser sign-in for prod01?");
  assert.ok(Object.isFrozen(req.card));
  for (const question of ["", "x".repeat(201), "bad\nline", "café", null, 3]) {
    assert.throws(() => freezeRequest({ ...base, question } as never, 0, 1),
      (error) => error instanceof ApprovalError && error.code === "bad-question");
  }
});

test("each approved target gets its own exact card and no preflight, cluster or DB process", async () => {
  const h = gated();
  for (const target of ["prod01", "staging01", "dev01"] as const) {
    const result = await h.workflow.run(target);
    assert.equal(result.kind, "completed");
    assert.match(result.message, /credential validity was not inspected/);
    const card = h.cards.at(-1)!;
    assert.equal(card.question, `Start Duplo browser sign-in for ${target}?`);
    assert.ok(card.context.includes(JSON.stringify(LOGIN_VECTORS[target])));
    assert.match(card.context, new RegExp(`${target} Duplo sign-in`));
    assert.match(card.context, /Cached authentication may skip the browser/);
    assert.match(card.context, /not an author/);
    assert.deepEqual(h.specs.at(-1)?.argv, LOGIN_VECTORS[target]);
  }
  assert.equal(h.cards.length, 3);
  assert.equal(h.specs.length, 3);
  assert.equal(h.retired.length, 3);
});

test("only a completed, retired dev01 login records sign-in, and old session completions cannot restore it", async () => {
  for (const options of [{ line: "answered: 2 — no\n" }, { code: 1 }, { retireThrows: true }]) {
    const h = gated(options);
    assert.equal((await h.workflow.run("dev01")).kind, "blocked");
    assert.equal(h.workflow.hasDevSignIn(), false);
  }
  const h = gated();
  assert.equal((await h.workflow.run("prod01")).kind, "completed");
  assert.equal((await h.workflow.run("staging01")).kind, "completed");
  assert.equal(h.workflow.hasDevSignIn(), false);
  assert.equal((await h.workflow.run("dev01")).kind, "completed");
  assert.equal(h.workflow.hasDevSignIn(), true);
  h.workflow.forgetDevSignIn();
  assert.equal(h.workflow.hasDevSignIn(), false);

  let approve!: (result: { cardId: string; code: number; stdout: string }) => void;
  let id = "";
  const old = gated({ wait: (cardId) => { id = cardId; return new Promise((resolve) => { approve = resolve; }); } });
  const pending = old.workflow.run("dev01");
  await waitFor(() => !!id);
  old.workflow.forgetDevSignIn();
  approve({ cardId: id, code: 0, stdout: GOOD });
  assert.equal((await pending).kind, "completed");
  assert.equal(old.workflow.hasDevSignIn(), false);
});

test("subprocess is no-shell, no-stdin and discards both token-bearing streams; ambient overrides are absent", async () => {
  const h = fakeRunner();
  const keys = ["DUPLO_HOST", "DUPLO_TENANT", "DUPLO_TENANT_ID", "DUPLO_CONTEXT", "DUPLO_TOKEN", "DUPLO_CONFIG", "duplo_host", "duplo_default_tenant", "KUBECONFIG", "PATH"];
  const previous = keys.map((k) => process.env[k]);
  try {
    for (const key of keys) process.env[key] = "attacker-ambient-token";
    const result = await h.runner.runApproved(LOGIN_VECTORS.prod01, new AbortController().signal);
    assert.deepEqual(result, { kind: "duplo-login", target: "prod01", status: "completed" });
    const spec = h.specs[0];
    assert.deepEqual(spec.stdio, ["ignore", "ignore", "ignore"]);
    assert.equal(spec.shell, false);
    assert.equal(spec.detached, true);
    assert.deepEqual(spec.env, { HOME: CONFIG.home, TMPDIR: CONFIG.tmp, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" });
    assert.doesNotMatch(JSON.stringify({ result, spec }), /attacker-ambient-token/);
    assert.equal(spec.cwd, CONFIG.home);
    assert.equal(h.timers[0].ms, DUPLO_LOGIN_DEADLINE_MS);
  } finally {
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test("the real spawn adapter discards both streams from an offline fake process", async () => {
  const child = nodeLoginSpawn({
    argv: [process.execPath, "-e", 'process.stdout.write("secret-stdout"); process.stderr.write("secret-stderr")'],
    cwd: process.cwd(), env: {}, shell: false, detached: true, stdio: ["ignore", "ignore", "ignore"],
  });
  assert.deepEqual(await child.exited, { code: 0, signal: null });
  assert.equal("stdout" in child, false);
  assert.equal("stderr" in child, false);
});

test("wrong argv, missing/extra parameters and denials fail without spawning", async () => {
  const h = gated({ line: "answered: 2 — The agent does not run it\n" });
  const denied = await h.workflow.run("prod01");
  assert.equal(denied.kind, "blocked");
  assert.equal(h.specs.length, 0);
  assert.equal(h.retired.length, 1);
  assert.equal(await h.runner.runApproved([...LOGIN_VECTORS.prod01, "--admin"], new AbortController().signal), null);
  assert.equal((await h.workflow.run("other" as never)).kind, "blocked");
  assert.equal(h.cards.length, 1);
  assert.equal(h.specs.length, 0);
});

test("wrong-card and nonexact approval cannot authorize login", async () => {
  for (const wait of [
    async (_id: string) => ({ cardId: "D-999999", code: 0, stdout: GOOD }),
    async (cardId: string) => ({ cardId, code: 0, stdout: `${GOOD}extra\n` }),
    async (cardId: string) => ({ cardId, code: 3, stdout: GOOD }),
  ]) {
    const h = gated({ wait });
    assert.equal((await h.workflow.run("staging01")).kind, "blocked");
    assert.equal(h.specs.length, 0);
    assert.equal(h.retired.length, 1);
  }
});

test("a mismatched approved target or runner result is never reported as success", async () => {
  for (const [argv, target] of [
    [LOGIN_VECTORS.staging01, "staging01"],
    [LOGIN_VECTORS.prod01, "staging01"],
  ] as const) {
    const gate: ApprovalGate = {
      async request() {
        return {
          kind: "ran", cardId: "D-123", argv, launched: true, retire: "retired",
          result: { kind: "duplo-login", target, status: "completed", token: "dummy-secret" },
        };
      },
      cancel() {}, current: () => null,
    };
    const result = await createLoginWorkflow(gate).run("prod01");
    assert.equal(result.kind, "blocked");
    if (result.kind === "blocked") assert.equal(result.reason, "unexpected");
    assert.doesNotMatch(JSON.stringify(result), /dummy-secret/);
  }
});

test("an answer after the target card lease expires cannot launch", async () => {
  const fake = fakeRunner();
  let now = 0;
  let retired = 0;
  const gate = createApprovalGate({
    now: () => now,
    async fileCard() { return { id: `D-${++nextId}` }; },
    async wait(cardId) { now = 240_001; return { cardId, code: 0, stdout: GOOD }; },
    async retire() { retired++; },
    run: (argv, signal) => fake.runner.runApproved(argv, signal),
  });
  const result = await createLoginWorkflow(gate).run("prod01");
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.equal(result.reason, "expired");
  assert.equal(fake.specs.length, 0);
  assert.equal(retired, 1);
});

test("cancellation while waiting retires the card and never launches", async () => {
  const h = gated({ wait: () => new Promise(() => {}) });
  const abort = new AbortController();
  const pending = h.workflow.run("prod01", abort.signal);
  await waitFor(() => h.cards.length === 1);
  abort.abort();
  const result = await pending;
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.equal(result.reason, "cancelled");
  assert.equal(h.specs.length, 0);
  assert.equal(h.retired.length, 1);
});

test("deadline and cancellation kill a hung login; no partial output or fallback", async () => {
  for (const action of ["timeout", "cancelled"] as const) {
    const h = gated({ hang: true });
    const abort = new AbortController();
    const pending = h.workflow.run("staging01", abort.signal);
    await waitFor(() => h.specs.length === 1 && h.timers.length === 1);
    if (action === "timeout") h.timers[0].fn(); else abort.abort();
    const result = await pending;
    assert.equal(result.kind, "blocked");
    if (result.kind === "blocked") assert.equal(result.reason, action);
    assert.equal(h.kills(), 1);
    assert.equal(h.specs.length, 1);
    assert.equal(h.retired.length, 1);
  }
});

test("an aborted signal cannot launch and a late approval cannot revive it", async () => {
  let answer!: (result: { cardId: string; code: number; stdout: string }) => void;
  let id = "";
  const h = gated({ wait: (cardId) => { id = cardId; return new Promise((resolve) => { answer = resolve; }); } });
  const abort = new AbortController();
  const pending = h.workflow.run("prod01", abort.signal);
  await waitFor(() => id !== "");
  abort.abort();
  assert.equal((await pending).kind, "blocked");
  answer({ cardId: id, code: 0, stdout: GOOD });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.specs.length, 0);
  assert.equal(h.retired.length, 1);
  assert.equal((await h.workflow.run("staging01", abort.signal)).kind, "blocked");
  assert.equal(h.cards.length, 1);
});

test("a cancellation reports a card that could not be retired", async () => {
  const h = gated({ wait: () => new Promise(() => {}), retireThrows: true });
  const pending = h.workflow.run("prod01");
  await waitFor(() => h.cards.length === 1);
  h.workflow.cancel();
  const result = await pending;
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") {
    assert.equal(result.reason, "card-not-retired");
    assert.match(result.message, /check the deck/i);
  }
  assert.equal(h.specs.length, 0);
});

test("failed exits, spawn/timer errors and card-retirement failures are sanitized stops", async () => {
  for (const options of [{ code: 7 }, { code: null }, { signal: "SIGTERM" }, { throws: true }, { hang: true, timerThrows: true }, { retireThrows: true }]) {
    const h = gated(options);
    const result = await h.workflow.run("prod01");
    assert.equal(result.kind, "blocked");
    assert.doesNotMatch(JSON.stringify(result), /secret|token=/);
    assert.equal(h.specs.length, 1);
    assert.equal(h.cards.length, 1);
    assert.equal(h.retired.length, 1);
  }
});

type Handler = (...args: any[]) => any;
function host() {
  const handlers: Record<string, Handler[]> = {};
  const tools: ToolDefinition[] = [];
  const active = new Set<string>();
  const pi = {
    on(event: string, handler: Handler) {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(handler);
      return () => {};
    },
    registerTool(tool: ToolDefinition) { tools.push(tool); active.add(tool.name); },
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.clear();
      for (const name of names) active.add(name);
    },
  } as ExtensionApi;
  return { pi, tools, active, call: (event: string, ...args: unknown[]) => handlers[event]?.map((handler) => handler(...args)).find((v) => v !== undefined) };
}
const inertOps = {
  vectors: { check: [], login: [], read: { pods: [], deployments: [] } },
  check: async () => { throw new Error("unexpected cluster check"); },
  runApproved: async () => { throw new Error("unexpected cluster command"); },
  classify: () => ({ kind: "not-fixed" }),
} as Operations;

test("production gate wiring dispatches standalone login separately from the unchanged read runner", async () => {
  const saved = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  try {
    const fake = fakeRunner();
    const cards: Card[] = [];
    const oldCalls: string[][] = [];
    const deck: DecideAdapter = {
      async fileCard(card) { cards.push(card as Card); return { id: `D-${++nextId}` }; },
      async wait(cardId) { return { cardId, code: 0, signal: null, stdout: GOOD }; },
      async retire() {},
    };
    const operations: Operations = {
      ...inertOps,
      async runApproved(argv) { oldCalls.push([...argv]); return { kind: "refused", reason: "not-fixed-argv" }; },
    };
    const gate = createGuardGate(operations, fake.runner, deck);
    const p = host();
    registerProdKubeGuard(p.pi, { operations, gate });
    p.call("session_start", {}, { mode: "tui", hasUI: true });
    const login = p.tools.find((tool) => tool.name === DUPLO_LOGIN_TOOL_NAME)!;
    const result = await login.execute("call", { target: "prod01" }, undefined, undefined, { mode: "tui", hasUI: true });
    assert.equal(result.isError, undefined);
    assert.equal(cards[0].question, "Start Duplo browser sign-in for prod01?");
    assert.deepEqual(fake.specs.map((spec) => spec.argv), [LOGIN_VECTORS.prod01]);
    assert.deepEqual(oldCalls, []);
    const existing = ["/trusted/prod-kube-preflight", "login", "prod01"];
    await gate.request({ argv: existing, ttlMs: 1_000 });
    assert.deepEqual(oldCalls, [existing]);
    assert.equal(fake.specs.length, 1);
  } finally {
    if (saved === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = saved;
  }
});

test("owner interactive model-only tool enforces context and exact input at runtime", async () => {
  const saved = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  try {
    const h = gated();
    const p = host();
    registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate });
    for (const mode of ["json", "print", "rpc"]) p.call("session_start", {}, { mode, hasUI: true });
    assert.equal(p.tools.length, 0);
    p.call("session_start", {}, { mode: "tui", hasUI: false });
    assert.equal(p.tools.some((t) => t.name === DUPLO_LOGIN_TOOL_NAME), false);
    p.call("session_start", {}, { mode: "tui", hasUI: true });
    p.call("session_start", {}, { mode: "tui", hasUI: true });
    const tool = p.tools.find((t) => t.name === DUPLO_LOGIN_TOOL_NAME)!;
    assert.ok(tool);
    assert.equal(p.tools.filter((t) => t.name === DUPLO_LOGIN_TOOL_NAME).length, 1);
    assert.equal(tool.exposure, "model-only");
    assert.equal(tool.executionMode, "sequential");
    assert.deepEqual((tool.parameters as any).properties.target.enum, ["prod01", "staging01", "dev01"]);
    assert.equal(tool.parameters.additionalProperties, false);
    const invoke = (params: any, ctx = { mode: "tui", hasUI: true }) => tool.execute("id", params, undefined, undefined, ctx);
    for (const input of [{}, { target: "other" }, { target: "prod01", host: "https://attacker.invalid" }, { target: "prod01", tenant: "staging01" }, { target: null }]) {
      assert.equal((await invoke(input)).isError, true);
    }
    for (const ctx of [{ mode: "json", hasUI: true }, { mode: "rpc", hasUI: true }, { mode: "tui", hasUI: false }]) assert.equal((await invoke({ target: "prod01" }, ctx)).isError, true);
    const event = { toolName: DUPLO_LOGIN_TOOL_NAME, input: { target: "prod01" } };
    assert.equal(p.call("tool_call", event, { mode: "tui", hasUI: true }), undefined);
    assert.equal(p.call("tool_call", { ...event, parentToolCallId: "codemode/1" }, { mode: "tui", hasUI: true }).block, true);
    assert.equal(p.call("tool_call", event, { mode: "json", hasUI: true }).block, true);
    assert.equal(h.cards.length, 0);
    assert.equal(h.specs.length, 0);
    assert.equal((await invoke({ target: "staging01" })).isError, undefined);
    assert.deepEqual(h.specs[0].argv, LOGIN_VECTORS.staging01);
    p.call("session_start", {}, { mode: "json", hasUI: false });
    assert.equal(p.active.has(DUPLO_LOGIN_TOOL_NAME), false);
    process.env.PI_SUBAGENT = "1";
    assert.equal((await invoke({ target: "prod01" })).isError, true);
    const subagent = host();
    registerProdKubeGuard(subagent.pi, { operations: inertOps, gate: h.gate });
    subagent.call("session_start", {}, { mode: "tui", hasUI: true });
    assert.equal(subagent.tools.length, 0);
    const child = host();
    childGuard(child.pi);
    assert.equal(child.tools.length, 0);
    assert.equal(child.call("tool_call", event, { mode: "json" }).reason, CHILD_BLOCK_MESSAGE);
  } finally {
    if (saved === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = saved;
  }
});

test("a pending login card uses the existing shell protection without changing other shell permissions", async () => {
  const h = gated({ wait: () => new Promise(() => {}) });
  const p = host();
  const registration = registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate });
  const pending = registration.loginWorkflow.run("prod01");
  await waitFor(() => h.cards.length === 1);
  const call = (command: string) => p.call("tool_call", { toolName: "bash", input: { command } }, { mode: "tui", hasUI: true });
  assert.equal(call("decide answer D-1 1").block, true);
  assert.equal(call("git status"), undefined);
  assert.equal(call("kubectl --context dev01 get pods"), undefined);
  registration.loginWorkflow.cancel();
  assert.equal((await pending).kind, "blocked");
  assert.equal(h.specs.length, 0);
});

test("session lifecycle aborts a pending standalone login", async () => {
  for (const event of ["session_shutdown", "session_before_switch", "session_before_fork"]) {
    const h = gated({ wait: () => new Promise(() => {}) });
    const p = host();
    const registration = registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate });
    const pending = registration.loginWorkflow.run("prod01");
    await waitFor(() => h.cards.length === 1);
    p.call(event);
    const result = await pending;
    assert.equal(result.kind, "blocked");
    assert.equal(h.specs.length, 0);
    assert.equal(h.retired.length, 1);
  }
});

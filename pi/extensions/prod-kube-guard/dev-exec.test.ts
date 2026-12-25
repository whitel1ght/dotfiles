import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  APPROVAL_LINE, APPROVE_OPTION_TEXT, createApprovalGate, freezeRequest, isReviewScript, MAX_REVIEW_SCRIPT_BYTES,
  SCRIPT_ARG_PREFIX, type Card,
} from "./approval.ts";
import childGuard, { CHILD_BLOCK_MESSAGE } from "./child-guard.ts";
import { createDecideAdapter, type DeckSpawn } from "./deck.ts";
import {
  createDevRunner, createDevWorkflow, createNodeDevSpawn, DEV_CONTEXT, DEV_ERROR_TAIL_CHARS, DEV_EXEC_DEADLINE_MS, DEV_EXEC_TOOL_NAME,
  DEV_NAMESPACE, DEV_OUTPUT_CAP_BYTES, DEV_SCRIPT_INDEX, devVector, fenceDevOutput,
} from "./dev-exec.ts";
import { createLoginRunner, LOGIN_VECTORS } from "./duplo-login.ts";
import type { ExtensionApi, ToolDefinition } from "./host.ts";
import { createGuardGate, registerProdKubeGuard } from "./index.ts";
import type { Operations, TrustedCommandConfig } from "./operations.ts";
import { DISCOVERY_CAP_BYTES, DISCOVERY_DEADLINE_MS, sha256, type PlanChild, type PlanSpawn, type PlanSpawnSpec } from "./plan-check.ts";

const CONFIG: TrustedCommandConfig = {
  preflightPath: "/fake/preflight", kubectlPath: "/fake/kubectl", cwd: "/fake/home",
  env: { HOME: "/fake/home", PATH: "/fake/bin", TMPDIR: "/fake/tmp", KUBECONFIG: "/fake/kube", PROD_KUBE_PREFLIGHT_CACHE: "/fake/cache" },
};
const GOOD = `${APPROVAL_LINE}\n`;
const SCRIPT = "# café\nprint('hello')\n";
let nextId = 150_000;

function pods(...entries: { name: string; phase?: string; ready?: boolean; containers?: boolean[] }[]): string {
  return JSON.stringify({ items: entries.map((entry) => ({
    metadata: { name: entry.name },
    status: { phase: entry.phase ?? "Running", containerStatuses: (entry.containers ?? [entry.ready ?? true]).map((ready) => ({ ready })) },
  })) });
}
const ONE_POD = pods({ name: "ecfx-admin-a" });
function stream(text: string): AsyncIterable<Uint8Array> {
  return (async function* () { if (text) yield new TextEncoder().encode(text); })();
}
function brokenStream(): AsyncIterable<Uint8Array> {
  return (async function* () { yield new TextEncoder().encode("partial"); throw new Error("stream-secret"); })();
}
type ChildScript = { stdout?: string; stderr?: string; code?: number | null; hang?: boolean; brokenStderr?: boolean };
function transport(options: { discovery?: ChildScript; exec?: ChildScript; onSpawn?: (spec: PlanSpawnSpec) => void; pid?: number } = {}) {
  const specs: PlanSpawnSpec[] = [];
  const inputs: string[] = [];
  const timers: { ms: number; fn: () => void }[] = [];
  let kills = 0;
  const spawn: PlanSpawn = (spec) => {
    specs.push(spec);
    options.onSpawn?.(spec);
    const executing = spec.argv.includes("exec");
    const config = executing ? options.exec ?? { stdout: "hello\n", code: 0 } : options.discovery ?? { stdout: ONE_POD, code: 0 };
    let resolve!: (value: { code: number | null; signal: string | null }) => void;
    const exited = new Promise<{ code: number | null; signal: string | null }>((r) => { resolve = r; });
    if (!config.hang) queueMicrotask(() => resolve({ code: config.code === undefined ? 0 : config.code, signal: null }));
    const child: PlanChild = {
      ...(options.pid ? { pid: options.pid } : {}), stdout: stream(config.stdout ?? ""),
      stderr: config.brokenStderr ? brokenStream() : stream(config.stderr ?? ""), exited,
      write: (value) => inputs.push(value), end() {},
      kill() { kills++; resolve({ code: null, signal: "SIGKILL" }); },
    };
    return child;
  };
  const runner = createDevRunner(CONFIG, { spawn, setTimer(ms, fn) { timers.push({ ms, fn }); return () => {}; } });
  return { runner, specs, inputs, timers, kills: () => kills };
}

function gated(options: {
  signedIn?: boolean; line?: string; wait?: (id: string, signal: AbortSignal) => Promise<{ cardId: string; code: number; stdout: string }>;
  failRetire?: boolean; transport?: ReturnType<typeof transport>; now?: () => number;
  retire?: (id: string, reason: string) => Promise<void>;
} = {}) {
  const child = options.transport ?? transport();
  const cards: Card[] = [];
  const retired: { id: string; reason: string }[] = [];
  const calls: string[] = [];
  let signedIn = options.signedIn ?? true;
  const gate = createApprovalGate({
    now: options.now ?? (() => 1000),
    async fileCard(card) { cards.push(card); calls.push("file"); return { id: `D-${++nextId}` }; },
    wait: options.wait ?? (async (cardId) => {
      calls.push("wait");
      const approve = cards.at(-1)?.options[0] ?? APPROVE_OPTION_TEXT;
      return { cardId, code: 0, stdout: options.line ?? `answered: 1 — ${approve}\n` };
    }),
    async retire(id, reason) {
      calls.push("retire"); retired.push({ id, reason });
      if (options.failRetire) throw new Error("secret-retire-error");
      await options.retire?.(id, reason);
    },
    run: (argv, signal) => { calls.push("run"); return child.runner.runApproved(argv, signal); },
  });
  const workflow = createDevWorkflow(gate, {
    isSignedIn: () => signedIn,
    runApproved: (argv, signal) => child.runner.runApproved(argv, signal),
  });
  return { ...child, cards, retired, calls, gate, workflow, setSignedIn: (value: boolean) => { signedIn = value; } };
}
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("timed out waiting for fake");
}

function extractScript(card: Card): string {
  const m = /\n([`~]+)python\n/.exec(card.context);
  assert.ok(m);
  const start = m.index + m[0].length;
  const end = card.context.indexOf(`\n${m[1]}\n`, start);
  assert.ok(end >= start);
  return card.context.slice(start, end);
}

test("script validation enforces UTF-8 bytes and rejects unsafe display or transport controls", () => {
  for (const bad of ["", " \n\t", "print(1)\0", "x\r\ny", "x\x1by", "x\x7fy", "x\x85y", "x\u202ey", "x\u2066y", "x\u2028y", "\ud800", "x".repeat(MAX_REVIEW_SCRIPT_BYTES + 1), "é".repeat(MAX_REVIEW_SCRIPT_BYTES / 2 + 1)]) {
    assert.equal(isReviewScript(bad), false, JSON.stringify(bad.slice(0, 40)));
    assert.throws(() => devVector(bad));
  }
  for (const good of ["x".repeat(MAX_REVIEW_SCRIPT_BYTES), "é".repeat(MAX_REVIEW_SCRIPT_BYTES / 2), "\tprint('hi')\n", "# ✅\npass"]) {
    assert.equal(isReviewScript(good), true);
  }
});

test("the card displays the exact script, digest and target, with an unbreakable fence", async () => {
  for (const script of [SCRIPT, "print('no final newline')", "# ```\n# ~~~\n\tprint('x')\n\n"]) {
    const h = gated();
    const result = await h.workflow.run(script);
    assert.equal(result.kind, "executed", JSON.stringify(result));
    assert.equal(h.cards.length, 1);
    assert.equal(extractScript(h.cards[0]), script);
    assert.match(h.cards[0].question, /dev01/);
    for (const part of [DEV_CONTEXT, DEV_NAMESPACE, "pod-prefix=ecfx-admin", `script-sha256=${sha256(script)}`, "Writes are allowed"]) {
      assert.ok(h.cards[0].context.includes(part), part);
    }
    assert.match(h.cards[0].context, /not an author/);
    assert.deepEqual(h.inputs, [script]);
    assert.deepEqual(h.calls, ["file", "wait", "retire", "run"]);
    assert.equal(h.retired[0].reason, "approved");
  }
});

test("maximal adversarial fence runs still fit the real adapter's card limit and go on stdin verbatim", async () => {
  const script = "`".repeat(MAX_REVIEW_SCRIPT_BYTES / 2) + "~".repeat(MAX_REVIEW_SCRIPT_BYTES / 2);
  const req = freezeRequest({ argv: devVector(script), ttlMs: 1000, verbatimScriptIndex: DEV_SCRIPT_INDEX }, 0, 1);
  assert.equal(extractScript(req.card), script);
  assert.ok(req.card.context.length < 64 * 1024);
  let sent = "";
  const spawn: DeckSpawn = () => ({
    stdout: stream("D-151000\n"), stderr: stream(""),
    exited: Promise.resolve({ code: 0, signal: null }),
    write(text) { sent += text; }, end() {}, kill() {},
  });
  const adapter = createDecideAdapter({ decideBin: "/fake/decide", spawn });
  assert.deepEqual(await adapter.fileCard(req.card), { id: "D-151000" });
  assert.equal(sent, req.card.context);
});

test("only canonical base64 from the frozen vector can become a reviewed script", () => {
  const vector = devVector(SCRIPT);
  for (const bad of [
    { argv: vector, verbatimScriptIndex: -1 }, { argv: vector, verbatimScriptIndex: 2 },
    { argv: vector, verbatimScriptIndex: 999 },
    { argv: [...vector.slice(0, -1), SCRIPT_ARG_PREFIX + "!!!"], verbatimScriptIndex: DEV_SCRIPT_INDEX },
    { argv: [...vector.slice(0, -1), SCRIPT_ARG_PREFIX + Buffer.from("a\0b").toString("base64")], verbatimScriptIndex: DEV_SCRIPT_INDEX },
  ]) assert.throws(() => freezeRequest({ ...bad, ttlMs: 1000 }, 0, 1));
});

test("runner fixes context, namespace, pod prefix and stdin, selecting the first fully ready running pod", async () => {
  const h = transport({ discovery: { stdout: pods(
    { name: "other" }, { name: "ecfx-admin-z", ready: false }, { name: "ecfx-admin-b" },
    { name: "ecfx-admin-pending", phase: "Pending" }, { name: "ecfx-admin-no", containers: [true, false] },
    { name: "ecfx-admin-empty", containers: [] }, { name: "ecfx-admin-a" },
  ) } });
  const result = await h.runner.runApproved(devVector(SCRIPT));
  assert.deepEqual(result, { kind: "dev01-exec", target: "dev01", status: "completed", stdout: "hello\n" });
  assert.deepEqual(h.specs[0].argv, ["/fake/kubectl", "--context", "dev01", "-n", "duploservices-dev01", "get", "pods", "--field-selector=status.phase=Running", "-o", "json"]);
  assert.deepEqual(h.specs[1].argv, ["/fake/kubectl", "--context", "dev01", "-n", "duploservices-dev01", "exec", "-i", "ecfx-admin-a", "--", "env", "PYTHONPATH=/app", "python", "-"]);
  assert.deepEqual(h.inputs, [SCRIPT]);
  for (const spec of h.specs) {
    assert.equal(spec.shell, false); assert.equal(spec.detached, true);
    assert.equal(spec.cwd, CONFIG.cwd); assert.deepEqual(spec.env, CONFIG.env);
  }
  assert.equal(h.specs[0].stdin, "ignore"); assert.equal(h.specs[1].stdin, "pipe");
  assert.deepEqual(h.timers.map((timer) => timer.ms), [DISCOVERY_DEADLINE_MS, DEV_EXEC_DEADLINE_MS]);
});

test("node transport requires the complete local stdin pipe and suppresses asynchronous pipe errors", async () => {
  for (const mode of ["complete", "incomplete", "error"] as const) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, kill() { return true; },
    });
    const calls: unknown[][] = [];
    const fakeSpawn = ((...args: unknown[]) => { calls.push(args); return child; }) as unknown as typeof spawn;
    const create = createNodeDevSpawn(fakeSpawn);
    const handle = create({ argv: ["/fake/kubectl", "exec"], cwd: CONFIG.cwd, env: CONFIG.env, shell: false, detached: true, stdin: "pipe" });
    assert.deepEqual(calls, [["/fake/kubectl", ["exec"], {
      cwd: CONFIG.cwd, env: CONFIG.env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"],
    }]]);
    if (mode === "complete") {
      const finished = once(child.stdin, "finish");
      handle.write(SCRIPT); handle.end();
      await finished;
    } else if (mode === "error") {
      const errored = once(child.stdin, "error");
      child.stdin.destroy(new Error("fake pipe error"));
      await errored;
    }
    child.emit("close", 0, null);
    assert.deepEqual(await handle.exited, mode === "complete" ? { code: 0, signal: null } : { code: null, signal: "stdin-error" });
  }
});

test("every vector mutation and a change during discovery refuse before exec", async () => {
  const good = devVector(SCRIPT);
  const otherSource = SCRIPT_ARG_PREFIX + Buffer.from("print('other')").toString("base64");
  for (const vector of [
    ["foreign", ...good.slice(1)], good.map((v, i) => i === 1 ? "prod01" : v),
    good.map((v, i) => i === 2 ? "duploservices-prod01" : v), good.map((v, i) => i === 3 ? "pod-prefix=other" : v),
    good.map((v, i) => i === 4 ? `script-sha256=${"0".repeat(64)}` : v),
    good.map((v, i) => i === DEV_SCRIPT_INDEX ? otherSource : v), [...good, "extra"], good.slice(0, -1),
  ]) {
    const h = transport();
    assert.equal((await h.runner.runApproved(vector)).kind, "refused");
    assert.equal(h.specs.length, 0);
  }
  for (const change of ["replace", "delete"] as const) {
    const mutable = [...good];
    const h = transport({ onSpawn: () => {
      if (change === "replace") mutable[DEV_SCRIPT_INDEX] = otherSource;
      else delete mutable[DEV_SCRIPT_INDEX];
    } });
    assert.equal((await h.runner.runApproved(mutable)).kind, "refused");
    assert.equal(h.specs.length, 1); assert.equal(h.inputs.length, 0);
  }
});

test("no pod, malformed discovery, errors, incomplete streams, stderr and credential-looking output are suppressed", async () => {
  for (const discovery of [
    { stdout: pods({ name: "ecfx-admin-x", ready: false }) }, { stdout: "not-json secret" },
    { code: 1, stdout: "secret stdout", stderr: "secret stderr" },
  ]) {
    const h = gated({ transport: transport({ discovery }) });
    const result = await h.workflow.run(SCRIPT);
    assert.equal(result.kind, "blocked"); assert.equal(h.specs.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /secret stdout|secret stderr|not-json/);
  }
  for (const exec of [
    { code: 0, stdout: "password=secret-value", stderr: "do not show" },
    { code: 0, stdout: "Bearer fake-access-token" },
    { code: 0, stdout: "postgresql://fake:dummy@example.invalid/db" },
    { code: 0, stdout: "safe partial", brokenStderr: true },
    { code: 0, stdout: "x".repeat(DEV_OUTPUT_CAP_BYTES - 2), stderr: "y".repeat(3) },
  ]) {
    const h = gated({ transport: transport({ exec }) });
    const result = await h.workflow.run(SCRIPT);
    assert.equal(result.kind, "blocked", JSON.stringify(exec).slice(0, 100));
    assert.doesNotMatch(JSON.stringify(result), /secret-value|fake-access-token|example\.invalid|safe partial/);
    if (exec.brokenStderr || (exec.stdout?.length ?? 0) >= DEV_OUTPUT_CAP_BYTES - 2) assert.ok(h.kills() >= 1);
  }
  const good = gated({ transport: transport({ exec: { code: 0, stdout: "untrusted \x1b[31mred\n```\n", stderr: "private stderr" } }) });
  const result = await good.workflow.run(SCRIPT);
  assert.equal(result.kind, "executed");
  if (result.kind === "executed") {
    assert.match(result.content, /untrusted dev01 output/); assert.match(result.content, /\\x1b/);
    assert.match(result.content, /````text/); assert.doesNotMatch(result.content, /private stderr/);
  }
  assert.match(fenceDevOutput("a ````` b"), /``````text/);
  assert.equal(DISCOVERY_CAP_BYTES, 8 * 1024 * 1024);
});

test("a failed script shows its exit code and a bounded credential-checked tail, and is never re-run", async () => {
  const traceback = gated({ transport: transport({ exec: { code: 1, stdout: "out line\n", stderr: "Traceback (most recent call last):\nValueError: bad court id\n" } }) });
  const failed = await traceback.workflow.run(SCRIPT);
  assert.equal(failed.kind, "blocked");
  if (failed.kind === "blocked") {
    assert.equal(failed.reason, "failed");
    assert.match(failed.message, /exited 1/);
    assert.match(failed.message, /ValueError: bad court id/);
    assert.match(failed.message, /untrusted data/);
    assert.match(failed.message, /nothing was re-run/i);
  }
  assert.equal(traceback.specs.filter((spec) => spec.argv.includes("exec")).length, 1);
  const credentialed = gated({ transport: transport({ exec: { code: 1, stdout: "ok\n", stderr: "password=hunter2-value\n" } }) });
  const suppressed = await credentialed.workflow.run(SCRIPT);
  assert.equal(suppressed.kind, "blocked");
  if (suppressed.kind === "blocked") {
    assert.match(suppressed.message, /exited 1/);
    assert.match(suppressed.message, /output was suppressed/);
    assert.doesNotMatch(suppressed.message, /hunter2/);
  }
  const longTail = gated({ transport: transport({ exec: { code: 3, stderr: "x".repeat(DEV_ERROR_TAIL_CHARS + 500) } }) });
  const bounded = await longTail.workflow.run(SCRIPT);
  assert.equal(bounded.kind, "blocked");
  if (bounded.kind === "blocked") assert.ok(bounded.message.length < DEV_ERROR_TAIL_CHARS + 600, `tail not bounded: ${bounded.message.length}`);
});

test("a refusal names its reason instead of one conflated exact-option message", async () => {
  for (const [wait, pattern] of [
    [async (cardId: string) => ({ cardId, code: 0, stdout: "answered: 2 — The agent does not run it\n" }), /not exactly option 1/],
    [async (cardId: string) => ({ cardId, code: 0, stdout: `${APPROVAL_LINE}\nextra\n` }), /not exactly option 1/],
    [async (cardId: string) => ({ cardId, code: 3, stdout: GOOD }), /deck wait failed/],
    [async (_cardId: string) => ({ cardId: "D-9999999", code: 0, stdout: GOOD }), /different card/],
  ] as const) {
    const h = gated({ wait });
    const result = await h.workflow.run(SCRIPT);
    assert.equal(result.kind, "blocked");
    if (result.kind === "blocked") {
      assert.equal(result.reason, "approval-refused");
      assert.match(result.message, pattern);
      assert.match(result.message, /nothing ran/i);
    }
    assert.equal(h.specs.length, 0);
  }
});

test("deadline and abort kill the process group during discovery or exec and suppress partial data", async () => {
  const originalKill = process.kill;
  const groups: number[] = [];
  process.kill = ((pid: number) => { groups.push(pid); return true; }) as typeof process.kill;
  try {
    for (const phase of ["discovery", "exec"] as const) for (const action of ["timeout", "abort"] as const) {
      const h = transport({ [phase]: { hang: true, stdout: "partial-secret" }, pid: 98765 });
      const abort = new AbortController();
      const pending = h.runner.runApproved(devVector(SCRIPT), abort.signal);
      await waitFor(() => h.timers.length === (phase === "discovery" ? 1 : 2));
      if (action === "timeout") h.timers.at(-1)!.fn(); else abort.abort();
      const result = await pending;
      assert.equal(result.kind, "dev01-exec");
      if (result.kind === "dev01-exec") assert.equal(result.status, action === "timeout" ? "timeout" : "cancelled");
      assert.doesNotMatch(JSON.stringify(result), /partial-secret/);
      assert.equal(h.kills(), 1);
    }
    assert.deepEqual(groups, [-98765, -98765, -98765, -98765]);
  } finally { process.kill = originalKill; }
});

test("denial, wrong card, malformed answers, expired lease and unretirable card launch nothing", async () => {
  for (const wait of [
    async (cardId: string) => ({ cardId, code: 0, stdout: "answered: 2 — no\n" }),
    async (cardId: string) => ({ cardId, code: 0, stdout: GOOD + "extra\n" }),
    async (cardId: string) => ({ cardId, code: 3, stdout: GOOD }),
    async (_cardId: string) => ({ cardId: "D-9999999", code: 0, stdout: GOOD }),
  ]) {
    const h = gated({ wait });
    assert.equal((await h.workflow.run(SCRIPT)).kind, "blocked");
    assert.equal(h.specs.length, 0); assert.equal(h.retired.length, 1);
  }
  let clock = 0;
  const expired = gated({ now: () => clock, wait: async (cardId) => { clock = 240_001; return { cardId, code: 0, stdout: GOOD }; } });
  assert.equal((await expired.workflow.run(SCRIPT)).kind, "blocked"); assert.equal(expired.specs.length, 0);
  const unretirable = gated({ failRetire: true });
  const refused = await unretirable.workflow.run(SCRIPT);
  assert.equal(refused.kind, "blocked");
  if (refused.kind === "blocked") assert.equal(refused.reason, "card-not-retired");
  assert.equal(unretirable.specs.length, 0);
  assert.doesNotMatch(JSON.stringify(refused), /secret-retire-error/);
  let now = 0;
  const slowRetire = gated({ now: () => now, retire: async () => { now = 240_001; } });
  const late = await slowRetire.workflow.run(SCRIPT);
  assert.equal(late.kind, "blocked");
  if (late.kind === "blocked") assert.equal(late.reason, "approval-expired");
  assert.equal(slowRetire.specs.length, 0);
});

test("failed or late card filing retires a known id without ever launching", async () => {
  for (const late of [false, true]) {
    const retired: string[] = [];
    let reject!: (error: Error) => void;
    let filed = false;
    const gate = createApprovalGate({
      now: () => 1,
      fileCard: async () => {
        filed = true;
        if (late) return new Promise((_resolve, rejectPromise) => { reject = rejectPromise; });
        throw Object.assign(new Error("fake add failure"), { cardId: "D-777777" });
      },
      wait: async () => { throw new Error("must not wait"); },
      retire: async (id) => { retired.push(id); },
      run: async () => { throw new Error("must not launch"); },
    });
    const abort = new AbortController();
    const pending = gate.request({ argv: devVector(SCRIPT), ttlMs: 1000, verbatimScriptIndex: DEV_SCRIPT_INDEX }, { signal: abort.signal });
    await waitFor(() => filed);
    if (late) {
      abort.abort();
      assert.equal((await pending).kind, "cancelled");
      reject(Object.assign(new Error("fake late add failure"), { cardId: "D-777777" }));
      await waitFor(() => retired.length === 1);
    } else {
      const result = await pending;
      assert.equal(result.kind, "error");
      assert.equal(result.cardId, "D-777777");
      assert.equal(result.launched, false);
    }
    assert.deepEqual(retired, ["D-777777"]);
  }
});

test("signal cancellation retires a waiting card; a late answer cannot resurrect it", async () => {
  let answer!: (result: { cardId: string; code: number; stdout: string }) => void;
  let id = "";
  const h = gated({ wait: (cardId) => { id = cardId; return new Promise((resolve) => { answer = resolve; }); } });
  const abort = new AbortController();
  const pending = h.workflow.run(SCRIPT, abort.signal);
  await waitFor(() => !!id);
  assert.equal((await h.workflow.run(SCRIPT)).kind, "blocked");
  abort.abort();
  assert.equal((await pending).kind, "blocked");
  answer({ cardId: id, code: 0, stdout: GOOD });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.specs.length, 0); assert.equal(h.retired.length, 1);
});

test("prior dev01 sign-in is required before filing a card and is checked fail-closed", async () => {
  const h = gated({ signedIn: false });
  let result = await h.workflow.run(SCRIPT);
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.match(result.message, /run duplo_login dev01 first/);
  assert.equal(h.cards.length, 0); assert.equal(h.specs.length, 0);
  h.setSignedIn(true);
  result = await h.workflow.run(SCRIPT);
  assert.equal(result.kind, "executed");
  const failing = createDevWorkflow(h.gate, { isSignedIn: () => { throw new Error("secret"); } });
  assert.equal((await failing.run(SCRIPT)).kind, "blocked");
  assert.equal(h.cards.length, 1);
});

type Handler = (...args: any[]) => any;
function host() {
  const handlers: Record<string, Handler[]> = {};
  const tools: ToolDefinition[] = [];
  const active = new Set<string>();
  const pi = {
    on(event: string, handler: Handler) { (handlers[event] ??= []).push(handler); return () => {}; },
    registerTool(tool: ToolDefinition) { tools.push(tool); active.add(tool.name); },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) { active.clear(); names.forEach((name) => active.add(name)); },
  } as ExtensionApi;
  return { pi, tools, active, call: (event: string, ...args: unknown[]) => handlers[event]?.map((handler) => handler(...args)).find((v) => v !== undefined) };
}
const inertOps = {
  vectors: { check: [], login: [], read: { pods: [], deployments: [] } },
  check: async () => { throw new Error("preflight must not run"); },
  runApproved: async () => { throw new Error("operations must not run"); },
  classify: () => ({ kind: "not-fixed" }),
} as Operations;

function wired(options: { waitForDev?: boolean; child?: ReturnType<typeof transport> } = {}) {
  const child = options.child ?? transport();
  const cards: Card[] = [];
  const retired: string[] = [];
  const loginCalls: string[][] = [];
  const login = createLoginRunner({ home: "/fake/home", tmp: "/fake/tmp" }, {
    spawn: (spec) => { loginCalls.push([...spec.argv]); return { exited: Promise.resolve({ code: 0, signal: null }), kill() {} }; },
  });
  const deck = {
    async fileCard(card: Card) { cards.push(card); return { id: `D-${++nextId}` }; },
    async wait(cardId: string) {
      if (options.waitForDev && cards.at(-1)?.question.startsWith("Run this exact Python")) return new Promise<never>(() => {});
      const approve = cards.at(-1)?.options[0] ?? APPROVE_OPTION_TEXT;
      return { cardId, code: 0, signal: null, stdout: `answered: 1 — ${approve}\n` };
    },
    async retire(_id: string, reason: string) { retired.push(reason); },
  };
  const gate = createGuardGate(inertOps, login, deck, undefined, undefined, child.runner);
  const p = host();
  const registration = registerProdKubeGuard(p.pi, { operations: inertOps, gate, devRunner: child.runner });
  return { ...p, ...child, registration, gate, loginCalls, cards, retired };
}

test("the production gate cannot dispatch dev exec from a non-verbatim card", () => {
  const h = wired();
  for (const verbatimScriptIndex of [undefined, 0, DEV_SCRIPT_INDEX - 1]) {
    assert.throws(() => h.gate.request({ argv: devVector(SCRIPT), ttlMs: 1000, verbatimScriptIndex }));
  }
  assert.equal(h.cards.length, 0); assert.equal(h.specs.length, 0);
});

test("owner registration, login isolation, exact schema, nested and child refusal", async () => {
  const saved = process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT;
  try {
    const h = wired();
    for (const mode of ["json", "print", "rpc"]) h.call("session_start", {}, { mode, hasUI: true });
    assert.equal(h.tools.length, 0);
    h.call("session_start", {}, { mode: "tui", hasUI: false });
    assert.equal(h.tools.some((tool) => tool.name === DEV_EXEC_TOOL_NAME), false);
    h.call("session_start", {}, { mode: "tui", hasUI: true });
    h.call("session_start", {}, { mode: "tui", hasUI: true });
    const tool = h.tools.find((item) => item.name === DEV_EXEC_TOOL_NAME)!;
    assert.ok(tool); assert.equal(h.tools.filter((item) => item.name === DEV_EXEC_TOOL_NAME).length, 1);
    assert.equal(tool.exposure, "model-only"); assert.equal(tool.executionMode, "sequential");
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(tool.parameters.required, ["script"]);
    assert.deepEqual(Object.keys(tool.parameters.properties as object), ["script", "readOnly"]);
    const invoke = (params: any, ctx = { mode: "tui", hasUI: true }) => tool.execute("id", params, undefined, undefined, ctx);
    for (const params of [{}, { script: "" }, { script: SCRIPT, target: "prod01" }, { script: SCRIPT, pod: "ecfx-admin" },
      { script: SCRIPT, readOnly: "yes" }, { script: SCRIPT, readOnly: true, pod: "ecfx-admin" }, { script: 1 }, { script: "x\0" }]) {
      assert.equal((await invoke(params)).isError, true);
    }
    for (const ctx of [{ mode: "json", hasUI: true }, { mode: "rpc", hasUI: true }, { mode: "tui", hasUI: false }]) assert.equal((await invoke({ script: SCRIPT }, ctx)).isError, true);
    const event = { toolName: DEV_EXEC_TOOL_NAME, input: { script: SCRIPT } };
    assert.equal(h.call("tool_call", event, { mode: "tui", hasUI: true }), undefined);
    for (const [e, ctx] of [[event, { mode: "json", hasUI: true }], [event, { mode: "tui", hasUI: false }], [{ ...event, parentToolCallId: "parent/1" }, { mode: "tui", hasUI: true }]] as const) {
      assert.equal(h.call("tool_call", e, ctx).block, true);
    }
    const child = host(); childGuard(child.pi);
    assert.equal(child.call("tool_call", event, { mode: "json" }).reason, CHILD_BLOCK_MESSAGE);
    const command = "kubectl --context dev01 -n duploservices-dev01 exec -i ecfx-admin-0 -- env PYTHONPATH=/app python - < script.py";
    for (const target of [h, child]) for (const name of ["bash", "bg_start"]) {
      assert.equal(target.call("tool_call", { toolName: name, input: { command } }, { mode: "tui", hasUI: true }).block, true);
    }
    assert.equal((await invoke({ script: SCRIPT })).isError, true);
    assert.equal(h.cards.length, 0);
    for (const target of ["prod01", "staging01"] as const) {
      assert.equal((await h.registration.loginWorkflow.run(target)).kind, "completed");
      assert.equal((await invoke({ script: SCRIPT })).isError, true);
    }
    assert.equal(h.specs.length, 0);
    assert.equal((await h.registration.loginWorkflow.run("dev01")).kind, "completed");
    const result = await invoke({ script: SCRIPT });
    assert.equal(result.isError, undefined); assert.match(result.content[0].text, /untrusted dev01 output/);
    assert.deepEqual(h.loginCalls, [LOGIN_VECTORS.prod01, LOGIN_VECTORS.staging01, LOGIN_VECTORS.dev01]);
    assert.equal(h.cards.length, 4); assert.deepEqual(h.inputs, [SCRIPT]);
    h.call("session_start", {}, { mode: "json", hasUI: false });
    assert.equal(h.active.has(DEV_EXEC_TOOL_NAME), false);
    process.env.PI_SUBAGENT = "1";
    assert.equal((await invoke({ script: SCRIPT })).isError, true);
    assert.equal(h.call("tool_call", event, { mode: "tui", hasUI: true }).block, true);
  } finally { if (saved === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = saved; }
});

test("read-only approval asks once per session and later read-only scripts and retries skip the card", async () => {
  const h = gated();
  const first = await h.workflow.run(SCRIPT, undefined, { readOnly: true });
  assert.equal(first.kind, "executed");
  assert.equal(h.cards.length, 1);
  assert.match(h.cards[0].question, /read-only dev01/);
  assert.equal(h.cards[0].options[0], "The agent runs read-only dev01 scripts in this session");
  assert.match(h.cards[0].context, /nothing runs on this approval/i);
  assert.match(h.cards[0].context, /PGOPTIONS/);
  assert.deepEqual(h.calls, ["file", "wait", "run", "retire"]);
  const execSpec = h.specs.find((spec) => spec.argv.includes("exec"))!;
  assert.ok(execSpec.argv.includes("PGOPTIONS=-c default_transaction_read_only=on"));
  assert.match(first.kind === "executed" ? first.content : "", /read-only exec completed under this session's read-only approval/);
  const retryScript = "# fixed variant\nprint('hello')\n";
  const beforeSpecs = h.specs.length;
  const second = await h.workflow.run(retryScript, undefined, { readOnly: true });
  assert.equal(second.kind, "executed");
  assert.equal(h.cards.length, 1);
  assert.ok(h.specs.length > beforeSpecs);
  assert.equal(h.inputs.at(-1), retryScript);
  const write = await h.workflow.run(SCRIPT);
  assert.equal(write.kind, "executed");
  assert.equal(h.cards.length, 2);
  const writeExec = h.specs.at(-1)!;
  assert.equal(writeExec.argv.includes("PGOPTIONS=-c default_transaction_read_only=on"), false);
});

test("a failed read-only script keeps the approval for the next retry; a declined card does not", async () => {
  const failed = gated({ transport: transport({ exec: { code: 1, stdout: "hidden" } }) });
  assert.equal((await failed.workflow.run(SCRIPT, undefined, { readOnly: true })).kind, "blocked");
  assert.equal(failed.cards.length, 1);
  const beforeSpecs = failed.specs.length;
  assert.equal((await failed.workflow.run(`${SCRIPT}# retry\n`, undefined, { readOnly: true })).kind, "blocked");
  assert.equal(failed.cards.length, 1);
  assert.ok(failed.specs.length > beforeSpecs);
  const declined = gated({ wait: async (cardId) => ({ cardId, code: 0, stdout: "answered: 2 — The agent does not run them\n" }) });
  assert.equal((await declined.workflow.run(SCRIPT, undefined, { readOnly: true })).kind, "blocked");
  assert.equal(declined.cards.length, 1);
  assert.equal((await declined.workflow.run(SCRIPT, undefined, { readOnly: true })).kind, "blocked");
  assert.equal(declined.cards.length, 2);
});

test("session shutdown, switch and fork cancel dev exec and clear the in-memory dev sign-in and read-only approval", async () => {
  for (const event of ["session_shutdown", "session_before_switch", "session_before_fork"]) {
    const h = wired();
    assert.equal((await h.registration.loginWorkflow.run("dev01")).kind, "completed");
    assert.equal((await h.registration.devWorkflow.run(SCRIPT, undefined, { readOnly: true })).kind, "executed");
    const cardsBefore = h.cards.length;
    h.call(event);
    assert.equal((await h.registration.loginWorkflow.run("dev01")).kind, "completed");
    assert.equal((await h.registration.devWorkflow.run(SCRIPT, undefined, { readOnly: true })).kind, "executed");
    assert.equal(h.cards.length, cardsBefore + 2);
  }
  for (const event of ["session_shutdown", "session_before_switch", "session_before_fork"]) {
    const h = wired();
    assert.equal((await h.registration.loginWorkflow.run("dev01")).kind, "completed");
    assert.equal(h.registration.loginWorkflow.hasDevSignIn(), true);
    h.call(event);
    assert.equal(h.registration.loginWorkflow.hasDevSignIn(), false);
    const result = await h.registration.devWorkflow.run(SCRIPT);
    assert.equal(result.kind, "blocked");
    assert.equal(h.cards.length, 1); assert.equal(h.specs.length, 0);
  }
  for (const event of ["session_shutdown", "session_before_switch", "session_before_fork"]) {
    const h = wired({ waitForDev: true });
    assert.equal((await h.registration.loginWorkflow.run("dev01")).kind, "completed");
    const pending = h.registration.devWorkflow.run(SCRIPT);
    await waitFor(() => h.cards.length === 2);
    const shell = h.call("tool_call", { toolName: "bash", input: { command: "decide answer D-1 1" } }, { mode: "tui", hasUI: true });
    assert.equal(shell.block, true);
    h.call(event);
    assert.equal((await pending).kind, "blocked");
    assert.equal(h.registration.loginWorkflow.hasDevSignIn(), false);
    assert.equal(h.specs.length, 0); assert.equal(h.retired.length, 2);
  }
  for (const event of ["session_shutdown", "session_before_switch", "session_before_fork"]) {
    const h = wired({ child: transport({ exec: { hang: true, stdout: "partial-secret" } }) });
    assert.equal((await h.registration.loginWorkflow.run("dev01")).kind, "completed");
    const pending = h.registration.devWorkflow.run(SCRIPT);
    await waitFor(() => h.specs.length === 2);
    h.call(event);
    const result = await pending;
    assert.equal(result.kind, "blocked");
    assert.doesNotMatch(JSON.stringify(result), /partial-secret/);
    await waitFor(() => h.kills() === 1);
    assert.equal(h.registration.loginWorkflow.hasDevSignIn(), false);
    assert.equal(h.retired.length, 2);
  }
});

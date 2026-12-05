import assert from "node:assert/strict";
import test from "node:test";

import {
  APPROVAL_LINE,
  DECLINE_OPTION_TEXT,
  createApprovalGate,
} from "./approval.ts";
import {
  createDecideAdapter,
  type DeckChild,
  type DeckExit,
  type DeckSpawnSpec,
} from "./deck.ts";
import {
  buildCheckArgv,
  buildLoginArgv,
  buildReadArgv,
  createOperations,
  type ChildExit,
  type ChildHandle,
  type OperationDeps,
  type SpawnFn,
  type SpawnSpec,
  type TrustedCommandConfig,
} from "./operations.ts";
import { createWorkflow } from "./workflow.ts";

const CONFIG: TrustedCommandConfig = {
  preflightPath: "/trusted/bin/prod-kube-preflight",
  kubectlPath: "/trusted/bin/kubectl",
  cwd: "/trusted/cwd",
  env: {
    HOME: "/trusted/home",
    PATH: "/trusted/bin:/usr/bin:/bin",
    TMPDIR: "/trusted/tmp",
    KUBECONFIG: "/trusted/home/.kube/config",
    PROD_KUBE_PREFLIGHT_CACHE: "/trusted/home/.duplo/cache",
  },
};

const VECTORS = {
  check: buildCheckArgv(CONFIG),
  login: buildLoginArgv(CONFIG),
  pods: buildReadArgv(CONFIG, "pods"),
  deployments: buildReadArgv(CONFIG, "deployments"),
};

const DECIDE_BIN = "/trusted/bin/decide";

type Script = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly hang?: boolean;
};

type Spawned = ChildHandle & DeckChild;

function streamOf(text: string): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  return (async function* () {
    if (text.length > 0) yield encoder.encode(text);
  })();
}

function makeChild(script: Script, onWrite?: (chunk: string) => void): Spawned {
  let resolveExit!: (exit: ChildExit) => void;
  let settled = false;
  const exited = new Promise<ChildExit>((resolve) => {
    resolveExit = resolve;
  });
  const done = (exit: DeckExit) => {
    if (settled) return;
    settled = true;
    resolveExit(exit);
  };
  const child: Spawned = {
    pid: 4242,
    stdout: streamOf(script.stdout ?? ""),
    stderr: streamOf(script.stderr ?? ""),
    exited,
    write(chunk) {
      onWrite?.(chunk);
    },
    end() {},
    kill(signal) {
      done({ code: null, signal: signal ?? "SIGKILL" });
    },
  };
  if (!script.hang) {
    queueMicrotask(() => done({ code: script.code ?? 0, signal: script.signal ?? null }));
  }
  return child;
}

function noTimers() {
  const entries: { ms: number; fn: () => void }[] = [];
  return {
    entries,
    setTimer(ms: number, fn: () => void) {
      entries.push({ ms, fn });
      return () => {};
    },
  };
}

type Event = { readonly source: "ops" | "deck"; readonly argv: readonly string[] };

let globalCardSeq = 5000;

class Harness {
  readonly opSpecs: SpawnSpec[] = [];
  readonly deckSpecs: DeckSpawnSpec[] = [];
  readonly events: Event[] = [];
  readonly deckStdin: { argv: readonly string[]; text: string }[] = [];
  readonly checkScripts: Script[];
  readonly waitLines: string[];
  readonly loginScript: Script;
  readonly readScripts: Partial<Record<"pods" | "deployments", Script>>;
  readonly operations;
  readonly deck;
  readonly gate;
  readonly workflow;
  readonly clock = { t: 1_000_000 };
  readonly opTimers = noTimers();
  readonly deckTimers = noTimers();
  readonly gateTimers = noTimers();

  constructor(options: {
    checkScripts: Script[];
    waitLines: string[];
    loginScript?: Script;
    readScripts?: Partial<Record<"pods" | "deployments", Script>>;
    advanceClockAfterWaitBy?: number;
    hangWait?: boolean;
  }) {
    this.checkScripts = options.checkScripts;
    this.waitLines = options.waitLines;
    this.loginScript = options.loginScript ?? { code: 0, stdout: "secret-login-output\n" };
    this.readScripts = options.readScripts ?? {};
    this.hangWait = options.hangWait === true;
    this.advanceClockAfterWaitBy = options.advanceClockAfterWaitBy ?? 0;

    const opDeps: OperationDeps = {
      spawn: this.spawnOperation,
      setTimer: this.opTimers.setTimer,
    };
    this.operations = createOperations(CONFIG, opDeps);
    this.deck = createDecideAdapter({
      decideBin: DECIDE_BIN,
      spawn: this.spawnDeck,
      setTimer: this.deckTimers.setTimer,
    });
    this.gate = createApprovalGate({
      now: () => this.clock.t,
      fileCard: (card, signal) => this.deck.fileCard(card, signal),
      wait: async (cardId, signal) => {
        const result = await this.deck.wait(cardId, signal);
        this.clock.t += this.advanceClockAfterWaitBy;
        return { cardId: result.cardId, code: result.code, stdout: result.stdout };
      },
      retire: (cardId, reason) => this.deck.retire(cardId, reason),
      run: (argv, signal) => this.operations.runApproved(argv, signal),
      setTimer: this.gateTimers.setTimer,
    });
    this.workflow = createWorkflow({
      operations: this.operations,
      gate: this.gate,
      ttlMs: 4 * 60_000,
    });
  }

  private hangWait: boolean;
  private advanceClockAfterWaitBy: number;

  private readonly spawnOperation: SpawnFn = (spec) => {
    this.opSpecs.push(spec);
    this.events.push({ source: "ops", argv: spec.argv });
    if (same(spec.argv, VECTORS.check)) {
      return makeChild(this.checkScripts.shift() ?? { code: 0 });
    }
    if (same(spec.argv, VECTORS.login)) return makeChild(this.loginScript);
    if (same(spec.argv, VECTORS.pods)) return makeChild(this.readScripts.pods ?? { code: 0, stdout: "" });
    if (same(spec.argv, VECTORS.deployments)) {
      return makeChild(this.readScripts.deployments ?? { code: 0, stdout: "" });
    }
    return makeChild({ code: 1, stderr: "unexpected command\n" });
  };

  private readonly spawnDeck = (spec: DeckSpawnSpec): DeckChild => {
    this.deckSpecs.push(spec);
    this.events.push({ source: "deck", argv: spec.argv });
    const verb = spec.argv[1];
    if (verb === "add") {
      const record = { argv: spec.argv, text: "" };
      this.deckStdin.push(record);
      const id = `D-${++globalCardSeq}`;
      return makeChild({ stdout: `${id}\n` }, (chunk) => {
        record.text += chunk;
      });
    }
    if (verb === "wait") {
      const line = this.waitLines.shift() ?? `${APPROVAL_LINE}\n`;
      return makeChild(this.hangWait ? { hang: true } : { stdout: line });
    }
    if (verb === "withdraw" || verb === "close") return makeChild({ code: 0 });
    return makeChild({ code: 1, stderr: "unexpected decide command\n" });
  };
}

function same(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function count(events: readonly Event[], source: Event["source"]): number {
  return events.filter((event) => event.source === source).length;
}

test("full login-required flow: dry check, login card, second check, separate read card", async () => {
  const h = new Harness({
    checkScripts: [{ code: 3 }, { code: 0 }],
    waitLines: [`${APPROVAL_LINE}\n`, `${APPROVAL_LINE}\n`],
    loginScript: { code: 0, stdout: "token=eyJsecret host=duplo.example\n", stderr: "token=eyJsecret\n" },
    readScripts: { pods: { code: 0, stdout: "NAME READY\npod-a 1/1\n" } },
  });

  const result = await h.workflow.run("pods");

  assert.equal(result.kind, "read");
  if (result.kind !== "read") return;
  assert.match(result.content, /```text\nNAME READY\npod-a 1\/1\n```$/);
  assert.equal(result.cardId, "D-5002");

  // Two cards were filed and waited on, and both were retired.
  const deckVerbs = h.deckSpecs.map((spec) => spec.argv[1]);
  assert.deepEqual(deckVerbs, ["add", "wait", "withdraw", "close", "add", "wait", "withdraw", "close"]);
  assert.deepEqual(
    h.deckSpecs.filter((spec) => spec.argv[1] === "wait").map((spec) => spec.argv[2]),
    ["D-5001", "D-5002"],
  );

  // No login or read command spawned before its card was filed and answered.
  const firstAdd = h.events.findIndex((event) => event.source === "deck" && event.argv[1] === "add");
  const firstWait = h.events.findIndex((event) => event.source === "deck" && event.argv[1] === "wait");
  const login = h.events.findIndex(
    (event) => event.source === "ops" && same(event.argv, VECTORS.login),
  );
  const secondAdd = h.events.findIndex(
    (event, index) => event.source === "deck" && event.argv[1] === "add" && index > firstWait,
  );
  const secondWait = h.events.findIndex(
    (event, index) => event.source === "deck" && event.argv[1] === "wait" && index > secondAdd,
  );
  const read = h.events.findIndex(
    (event) => event.source === "ops" && same(event.argv, VECTORS.pods),
  );
  assert.ok(firstAdd >= 0 && firstWait > firstAdd);
  assert.ok(login > firstWait && login < secondAdd);
  assert.ok(secondAdd > login && secondWait > secondAdd);
  assert.ok(read > secondWait);

  // The two cards carry different frozen argv contexts, not one generic command.
  assert.match(h.deckStdin[0].text, /prod-kube-preflight/);
  assert.match(h.deckStdin[0].text, /login/);
  assert.match(h.deckStdin[0].text, /Option 1 runs the fixed helper, which opens a browser; the human must finish the sign-in there\. Nothing else runs until it succeeds\./);
  assert.doesNotMatch(h.deckStdin[1].text, /opens a browser/);
  assert.doesNotMatch(h.deckStdin[0].text, /duploservices-prod01/);
  assert.match(h.deckStdin[1].text, /kubectl/);
  assert.match(h.deckStdin[1].text, /duploservices-prod01/);
  assert.match(h.deckStdin[1].text, /pods/);

  // No auth or stderr output reaches the workflow result.
  const serialized = JSON.stringify(result);
  for (const secret of ["eyJsecret", "duplo.example", "token="]) {
    assert.ok(!serialized.includes(secret), `leaked ${secret}`);
  }
  assert.equal(count(h.events, "ops"), 4);
});

test("stale check returns the fixed remedy without filing a card", async () => {
  const line = "prod-kube-preflight: prod01 cached k8s credential is stale; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight login";
  const h = new Harness({ checkScripts: [{ code: 3, stderr: `${line}\ntoken=secret` }], waitLines: [] });
  const result = await h.workflow.run("pods");
  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.reason, "check-login-stale");
  assert.match(result.message, /delete the stale k8s-creds\.json/);
  assert.doesNotMatch(result.message, /token=secret/);
  assert.equal(h.deckSpecs.length, 0);
  assert.equal(h.opSpecs.length, 1);
});

test("login exit-3 diagnostics produce sanitized workflow stops", async () => {
  const cases = [
    ["prod-kube-preflight: prod01 sign-in did not complete within 180s", "login-timeout"],
    ["prod-kube-preflight: prod01 sign-in returned a credential with no verifiable JWT expiry; not ready", "login-credential-stale"],
    ["prod-kube-preflight: prod01 sign-in returned an expired credential; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight login", "login-credential-stale"],
    ["prod-kube-preflight: prod01 sign-in completed but the cached k8s credential is still stale; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight check", "login-credential-stale"],
    ["prod-kube-preflight: prod01 sign-in completed but the local cache is still expired or missing; run: prod-kube-preflight check", "login-credential-stale"],
    ["unrecognized", "login-not-completed"],
  ] as const;
  for (const [line, reason] of cases) {
    const h = new Harness({ checkScripts: [{ code: 3 }], waitLines: [`${APPROVAL_LINE}\n`], loginScript: { code: 3, stderr: `${line}\ntoken=secret` } });
    const result = await h.workflow.run("pods");
    assert.equal(result.kind, "blocked");
    if (result.kind !== "blocked") continue;
    assert.equal(result.reason, reason);
    assert.doesNotMatch(result.message, /token=secret/);
    if (reason === "login-credential-stale") assert.match(result.message, /still stale or unverifiable/);
    if (reason === "login-not-completed") assert.match(result.message, /human did not complete/);
    assert.equal(h.opSpecs.length, 2);
  }
});

test("a denied login card never spawns login or read", async () => {
  const h = new Harness({
    checkScripts: [{ code: 3 }],
    waitLines: [`answered: 2 — ${DECLINE_OPTION_TEXT}\n`],
  });

  const result = await h.workflow.run("pods");

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.reason, "approval-refused");
  assert.deepEqual(h.opSpecs.map((spec) => spec.argv), [VECTORS.check]);
  const verbs = h.deckSpecs.map((spec) => spec.argv[1]);
  assert.deepEqual(verbs, ["add", "wait", "withdraw", "close"]);
});

test("a stale card answer is refused after the lease and never spawns login", async () => {
  const h = new Harness({
    checkScripts: [{ code: 3 }],
    waitLines: [`${APPROVAL_LINE}\n`],
    advanceClockAfterWaitBy: 5 * 60_000,
  });

  const result = await h.workflow.run("pods");

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.reason, "approval-expired");
  assert.deepEqual(h.opSpecs.map((spec) => spec.argv), [VECTORS.check]);
  assert.deepEqual(
    h.deckSpecs.map((spec) => spec.argv[1]),
    ["add", "wait", "withdraw", "close"],
  );
});

test("cancelling during the card wait retires the card and never spawns login", async () => {
  const h = new Harness({
    checkScripts: [{ code: 3 }],
    waitLines: [`${APPROVAL_LINE}\n`],
    hangWait: true,
  });
  const controller = new AbortController();

  const pending = h.workflow.run("pods", { signal: controller.signal });
  await waitFor(() => h.deckSpecs.some((spec) => spec.argv[1] === "wait"));
  controller.abort();

  const result = await pending;
  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.reason, "cancelled");
  assert.deepEqual(h.opSpecs.map((spec) => spec.argv), [VECTORS.check]);
  const verbs = h.deckSpecs.map((spec) => spec.argv[1]);
  assert.deepEqual(verbs, ["add", "wait", "withdraw", "close"]);
});

test("a second check that is still stale stops before filing a read card", async () => {
  const h = new Harness({
    checkScripts: [{ code: 3 }, { code: 3 }],
    waitLines: [`${APPROVAL_LINE}\n`],
    loginScript: { code: 0, stdout: "token=eyJsecret\n" },
  });

  const result = await h.workflow.run("pods");

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.reason, "stale-after-login");
  assert.deepEqual(h.opSpecs.map((spec) => spec.argv), [
    VECTORS.check,
    VECTORS.login,
    VECTORS.check,
  ]);
  assert.deepEqual(h.deckSpecs.map((spec) => spec.argv[1]), ["add", "wait", "withdraw", "close"]);
});

async function waitFor(ok: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ok()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(ok(), "timed out waiting for the expected adapter call");
}
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEADLINES,
  FIXED_CONTEXT,
  FIXED_NAMESPACE,
  OUTPUT_CAP_BYTES,
  OperationError,
  buildCheckArgv,
  buildLoginArgv,
  buildReadArgv,
  classifyCommand,
  createOperations,
  sanitizeEnv,
  type ChildExit,
  type ChildHandle,
  type ApprovedOutcome,
  type OperationDeps,
  type ReadResource,
  type SpawnFn,
  type SpawnSpec,
  type TrustedCommandConfig,
} from "./operations.ts";

const CONFIG: TrustedCommandConfig = {
  preflightPath: "/opt/pi/bin/prod-kube-preflight",
  kubectlPath: "/opt/pi/bin/kubectl",
  cwd: "/tmp/pi-prod-kube-guard",
  env: {
    HOME: "/tmp/pi-home",
    PATH: "/opt/pi/bin:/usr/bin:/bin",
    TMPDIR: "/tmp/pi-tmp",
    KUBECONFIG: "/tmp/pi-kube/config",
    PROD_KUBE_PREFLIGHT_CACHE: "/tmp/pi-cache",
  },
};

type Script = {
  stdout?: readonly (string | Uint8Array)[];
  stderr?: readonly (string | Uint8Array)[];
  code?: number | null;
  signal?: string | null;
  /** Keep the child alive until kill()/deadline/abort. */
  hang?: boolean;
  /** Yield the given chunks, then leave the pipe open forever. */
  stall?: boolean;
  /** Record kill(), but do not settle exited (a child that refuses to resolve). */
  ignoreKill?: boolean;
};

function streamOf(
  chunks: readonly (string | Uint8Array)[],
  stall: boolean = false,
): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  return (async function* () {
    for (const chunk of chunks) {
      yield typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    }
    if (stall) await new Promise<never>(() => {});
  })();
}

function stalledStream(): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
      };
    },
  };
}

function fakeSpawn(...scripts: Script[]) {
  const specs: SpawnSpec[] = [];
  const kills: string[] = [];
  let index = 0;

  const spawn: SpawnFn = (spec) => {
    specs.push(spec);
    const script = scripts[index++] ?? {};
    let resolveExit: (exit: ChildExit) => void = () => {};
    let settled = false;
    const exited = new Promise<ChildExit>((resolve) => {
      resolveExit = resolve;
    });
    const done = (exit: ChildExit) => {
      if (settled) return;
      settled = true;
      resolveExit(exit);
    };
    const child: ChildHandle = {
      stdout: streamOf(script.stdout ?? [], script.stall === true),
      stderr: streamOf(script.stderr ?? [], script.stall === true),
      exited,
      kill(signal) {
        kills.push(signal ?? "SIGTERM");
        if (!script.ignoreKill) done({ code: null, signal: signal ?? "SIGKILL" });
      },
    };
    if (!script.hang) {
      setImmediate(() => done({ code: script.code ?? 0, signal: script.signal ?? null }));
    }
    return child;
  };

  return { specs, kills, spawn };
}

function fakeTimers() {
  const entries: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const setTimer = (ms: number, fn: () => void) => {
    const entry = { ms, fn, cancelled: false };
    entries.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return { entries, setTimer };
}

function makeOps(...scripts: Script[]) {
  const fake = fakeSpawn(...scripts);
  const timers = fakeTimers();
  const ops = createOperations(CONFIG, { spawn: fake.spawn, setTimer: timers.setTimer });
  return { ops, specs: fake.specs, kills: fake.kills, timers };
}

function asLogin(out: ApprovedOutcome) {
  if (out.kind !== "login") assert.fail(`expected login, got ${out.kind}`);
  return out.outcome;
}

function asRead(out: ApprovedOutcome) {
  if (out.kind !== "read") assert.fail(`expected read, got ${out.kind}`);
  return out.outcome;
}

test("fixed vectors use trusted absolute program paths and exact prod strings", () => {
  const check = buildCheckArgv(CONFIG);
  const login = buildLoginArgv(CONFIG);
  const pods = buildReadArgv(CONFIG, "pods");
  const deployments = buildReadArgv(CONFIG, "deployments");

  assert.deepEqual(check, [CONFIG.preflightPath, "check", "prod01"]);
  assert.deepEqual(login, [CONFIG.preflightPath, "login", "prod01"]);
  assert.deepEqual(pods, [
    CONFIG.kubectlPath,
    "--context",
    "prod01",
    "--namespace",
    "duploservices-prod01",
    "get",
    "pods",
  ]);
  assert.deepEqual(deployments, [
    CONFIG.kubectlPath,
    "--context",
    "prod01",
    "--namespace",
    "duploservices-prod01",
    "get",
    "deployments",
  ]);
  assert.equal(FIXED_CONTEXT, "prod01");
  assert.equal(FIXED_NAMESPACE, "duploservices-prod01");
  for (const argv of [check, login, pods, deployments]) assert.ok(Object.isFrozen(argv));
});

test("classification matches only the fixed vectors and rejects lookalikes", () => {
  assert.deepEqual(classifyCommand(CONFIG, buildCheckArgv(CONFIG)), { kind: "check" });
  assert.deepEqual(classifyCommand(CONFIG, buildLoginArgv(CONFIG)), { kind: "login" });
  assert.deepEqual(classifyCommand(CONFIG, buildReadArgv(CONFIG, "pods")), {
    kind: "read",
    resource: "pods",
  });

  const lookalikes: readonly string[][] = [
    [CONFIG.preflightPath, "check", "prod02"],
    [CONFIG.preflightPath, "login", "prod01", "extra"],
    [CONFIG.preflightPath, "login", "prod02"],
    ["prod-kube-preflight", "login", "prod01"],
    [CONFIG.kubectlPath, "--context", "prod02", "--namespace", FIXED_NAMESPACE, "get", "pods"],
    [CONFIG.kubectlPath, "--context", FIXED_CONTEXT, "--namespace", "default", "get", "pods"],
    [...buildReadArgv(CONFIG, "pods"), "pod-a"],
    [...buildReadArgv(CONFIG, "pods"), "-o", "yaml"],
    [CONFIG.kubectlPath, "--context", FIXED_CONTEXT, "get", "pods"],
    ["kubectl", ...buildReadArgv(CONFIG, "pods").slice(1)],
  ];
  for (const argv of lookalikes) {
    assert.deepEqual(classifyCommand(CONFIG, argv), { kind: "not-fixed" }, argv.join(" "));
  }
});

test("sanitized environment is exactly the trusted allowlist", () => {
  const env = sanitizeEnv(CONFIG);
  assert.deepEqual(env, CONFIG.env);
  assert.deepEqual(Object.keys(env).sort(), [
    "HOME",
    "KUBECONFIG",
    "PATH",
    "PROD_KUBE_PREFLIGHT_CACHE",
    "TMPDIR",
  ]);
  assert.ok(Object.isFrozen(env));
});

test("dry check takes no argv, runs the fixed check vector and reports ready", async () => {
  const { ops, specs } = makeOps({ code: 0, stdout: ["prod-kube-preflight: safe line\n"] });
  const out = await ops.check();

  assert.deepEqual(out, { kind: "ready", message: "cached credentials are usable" });
  assert.equal(specs.length, 1);
  assert.deepEqual(specs[0].argv, ops.vectors.check);
  assert.deepEqual(specs[0].argv, [CONFIG.preflightPath, "check", "prod01"]);
});

test("dry check maps 3, 2 and other exits without leaking output", async () => {
  const cases: readonly [number, string][] = [
    [3, "login-required"],
    [2, "config-error"],
    [7, "failed"],
  ];
  const secret = "token=eyJsecret host=prod01.duplo.example cache=/tmp/pi-cache";
  for (const [code, kind] of cases) {
    const { ops } = makeOps({ code, stdout: [secret], stderr: [secret] });
    const out = await ops.check();
    assert.equal(out.kind, kind);
    assert.ok(!JSON.stringify(out).includes("eyJsecret"));
    assert.ok(!JSON.stringify(out).includes("duplo.example"));
    assert.ok(!JSON.stringify(out).includes("pi-cache"));
  }
});

test("dry check carries fixed stale/expired remediation without host, cache, token or auth", async () => {
  const secret = "host=prod01.duplo.example cache=/tmp/pi-cache token=eyJsecret";
  const staleLine =
    "prod-kube-preflight: prod01 cached k8s credential is stale; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight login";
  const expiredLine =
    "prod-kube-preflight: prod01 cached Duplo credentials are expired or missing; run: prod-kube-preflight login";
  const cases: readonly [string, RegExp][] = [
    [staleLine, /stale k8s-creds\.json in the Duplo cache dir, then run prod-kube-preflight login/],
    [expiredLine, /expired or missing; run prod-kube-preflight login/],
  ];

  for (const [line, expected] of cases) {
    const { ops, specs } = makeOps({ code: 3, stdout: [secret], stderr: [line, "\n", secret] });
    const out = await ops.check();

    assert.equal(out.kind, "login-required");
    assert.match(out.message, expected);
    for (const needle of ["duplo.example", "pi-cache", "eyJsecret", "prod01.duplo"]) {
      assert.ok(!out.message.includes(needle), `remediation leaked ${needle}`);
    }
    assert.equal(specs.length, 1);
    assert.deepEqual(specs[0].argv, ops.vectors.check);
    assert.ok(!sameArgv(specs[0].argv, ops.vectors.login));
  }
});

function sameArgv(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

test("approved runner refuses the check vector, lookalikes and unknown argv without spawning", async () => {
  const { ops, specs } = makeOps();

  assert.deepEqual(await ops.runApproved(ops.vectors.check), {
    kind: "refused",
    reason: "check-not-approved",
  });
  for (const argv of [
    [CONFIG.preflightPath, "login", "prod02"],
    [...ops.vectors.read.pods, "pod-a"],
    [...ops.vectors.read.pods, "-o", "json"],
    ["/usr/bin/env", CONFIG.kubectlPath, "get", "pods"],
    [CONFIG.kubectlPath, "--context", "prod02", "--namespace", FIXED_NAMESPACE, "get", "pods"],
  ]) {
    assert.deepEqual(await ops.runApproved(argv), {
      kind: "refused",
      reason: "not-fixed-argv",
    });
  }
  assert.equal(specs.length, 0);
});

test("approved login runs the exact frozen login argv once and suppresses raw auth output", async () => {
  const secret =
    "ExecCredential token=eyJraw host=prod01.duplo.example cache=/tmp/pi-cache,plan,tenant,k8s-creds.json";
  const { ops, specs, kills } = makeOps({ code: 0, stdout: [secret], stderr: [secret] });
  const out = await ops.runApproved(ops.vectors.login);

  assert.deepEqual(out, {
    kind: "login",
    outcome: { kind: "signed-in", message: "Duplo sign-in completed" },
  });
  assert.equal(specs.length, 1);
  assert.deepEqual(specs[0].argv, [CONFIG.preflightPath, "login", "prod01"]);
  assert.equal(kills.length, 0);
  const serialized = JSON.stringify(out);
  for (const needle of ["eyJraw", "duplo.example", "pi-cache", "ExecCredential"]) {
    assert.ok(!serialized.includes(needle), `outcome leaked ${needle}`);
  }
});

test("approved login maps not-completed, refused and failure without raw output", async () => {
  const cases: readonly [number, string][] = [
    [3, "not-completed"],
    [2, "refused"],
    [9, "failed"],
  ];
  for (const [code, kind] of cases) {
    const { ops } = makeOps({ code, stdout: ["token=secret"], stderr: ["host=prod01"] });
    const out = await ops.runApproved(ops.vectors.login);
    const outcome = asLogin(out);
    assert.equal(outcome.kind, kind);
    assert.ok(!JSON.stringify(out).includes("secret"));
    assert.ok(!JSON.stringify(out).includes("prod01.duplo"));
  }
});

test("approved read returns complete stdout for pods and deployments", async () => {
  for (const resource of ["pods", "deployments"] as const) {
    const text =
      resource === "pods" ? "NAME READY\npod-a 1/1\n" : "NAME READY\nweb 2/2\n";
    const { ops, specs } = makeOps({ code: 0, stdout: [text] });
    const out = await ops.runApproved(ops.vectors.read[resource]);

    assert.deepEqual(out, {
      kind: "read",
      resource,
      outcome: { kind: "read", code: 0, trust: "untrusted", stdout: text },
    });
    assert.equal(specs.length, 1);
    assert.deepEqual(specs[0].argv, ops.vectors.read[resource]);
    assert.deepEqual(specs[0].argv.slice(-2), ["get", resource]);
  }
});

test("approved read escapes terminal control characters but keeps untrusted labelling", async () => {
  const text =
    "NAME\tREADY\npod-\u001b[31mred\u001b[0m\u0000\u0007\u007f\u009b\r\nnext\n";
  const { ops } = makeOps({ code: 0, stdout: [text] });
  const out = await ops.runApproved(ops.vectors.read.pods);
  const outcome = asRead(out);

  assert.equal(outcome.kind, "read");
  if (outcome.kind !== "read") return;
  assert.equal(outcome.trust, "untrusted");
  assert.equal(
    outcome.stdout,
    "NAME\tREADY\npod-\\x1b[31mred\\x1b[0m\\x00\\x07\\x7f\\x9b\\x0d\nnext\n",
  );
  assert.ok(
    ![...outcome.stdout].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (
        code <= 0x08 ||
        code === 0x0b ||
        code === 0x0c ||
        (code >= 0x0e && code <= 0x1f) ||
        (code >= 0x7f && code <= 0x9f)
      );
    }),
  );
});

test("approved read failures suppress stderr, host and partial output", async () => {
  const { ops } = makeOps({
    code: 1,
    stdout: ["partial"],
    stderr: ["Unable to connect to the server: https://prod01.duplo.example\n"],
  });
  const out = await ops.runApproved(ops.vectors.read.pods);

  assert.deepEqual(out, {
    kind: "read",
    resource: "pods",
    outcome: { kind: "failed", code: 1, message: "kubectl read failed; output suppressed" },
  });
  assert.ok(!JSON.stringify(out).includes("duplo.example"));
  assert.ok(!JSON.stringify(out).includes("partial"));
});

test("check, login and read share one frozen environment, fixed cwd and no shell/stdin", async () => {
  const { ops, specs } = makeOps({ code: 0 }, { code: 0 }, { code: 0 });
  await ops.check();
  await ops.runApproved(ops.vectors.login);
  await ops.runApproved(ops.vectors.read.deployments);

  assert.equal(specs.length, 3);
  const envs = specs.map((spec) => spec.env);
  assert.equal(envs[1], envs[0]);
  assert.equal(envs[2], envs[0]);
  assert.deepEqual(envs[0], CONFIG.env);
  for (const spec of specs) {
    assert.ok(Object.isFrozen(spec));
    assert.ok(Object.isFrozen(spec.argv));
    assert.ok(Object.isFrozen(spec.env));
    assert.equal(spec.shell, false);
    assert.equal(spec.stdin, "ignore");
    assert.equal(spec.detached, true);
    assert.equal(spec.cwd, CONFIG.cwd);
    assert.ok(spec.argv[0].startsWith("/"));
  }
});

test("each operation gets its own deadline; timeout kills once and cancels the timer", async () => {
  const { ops, specs, kills, timers } = makeOps({ hang: true }, { hang: true }, { hang: true });
  const pCheck = ops.check();
  const pLogin = ops.runApproved(ops.vectors.login);
  const pRead = ops.runApproved(ops.vectors.read.pods);

  assert.equal(specs.length, 3);
  assert.deepEqual(
    timers.entries.map((entry) => entry.ms),
    [DEADLINES.check, DEADLINES.login, DEADLINES.read],
  );
  assert.equal(new Set(timers.entries.map((entry) => entry.ms)).size, 3);

  for (const entry of timers.entries) entry.fn();
  const [check, login, read] = await Promise.all([pCheck, pLogin, pRead]);

  assert.equal(check.kind, "timeout");
  assert.equal(login.kind, "login");
  assert.equal(login.outcome.kind, "timeout");
  assert.equal(read.kind, "read");
  assert.equal(read.outcome.kind, "timeout");
  assert.deepEqual(kills, ["SIGKILL", "SIGKILL", "SIGKILL"]);
  for (const entry of timers.entries) assert.equal(entry.cancelled, true);
});

test("abort mid-flight kills once and reports cancelled; timer is cleaned up", async () => {
  const { ops, kills, timers } = makeOps({ hang: true });
  const controller = new AbortController();
  const pending = ops.check({ signal: controller.signal });

  controller.abort();
  controller.abort();
  const out = await pending;

  assert.equal(out.kind, "cancelled");
  assert.deepEqual(kills, ["SIGKILL"]);
  assert.equal(timers.entries[0].cancelled, true);
});

test("a pre-aborted signal refuses/returns cancelled without spawning", async () => {
  const { ops, specs, timers } = makeOps();
  const controller = new AbortController();
  controller.abort();

  assert.equal((await ops.check({ signal: controller.signal })).kind, "cancelled");
  assert.deepEqual(await ops.runApproved(ops.vectors.login, controller.signal), {
    kind: "refused",
    reason: "aborted",
  });
  assert.equal(specs.length, 0);
  assert.equal(timers.entries.length, 0);
});

test("bounded output: read over the cap is killed and suppressed", async () => {
  const chunks = Array.from(
    { length: Math.ceil(OUTPUT_CAP_BYTES / 1024) + 2 },
    () => "x".repeat(1024),
  );
  const { ops, kills } = makeOps({ code: 0, stdout: chunks });
  const out = await ops.runApproved(ops.vectors.read.pods);
  const outcome = asRead(out);

  assert.deepEqual(out, {
    kind: "read",
    resource: "pods",
    outcome: { kind: "output-limit", message: "kubectl output exceeded the cap; output suppressed" },
  });
  assert.deepEqual(kills, ["SIGKILL"]);
  assert.equal(outcome.kind, "output-limit");
  assert.ok(!Object.hasOwn(outcome, "stdout"));
});

test("bounded output: auth over the cap fails without raw output", async () => {
  const chunks = Array.from(
    { length: Math.ceil(OUTPUT_CAP_BYTES / 1024) + 2 },
    () => "y".repeat(1024),
  );
  const { ops, kills } = makeOps({ code: 0, stdout: chunks });
  const out = await ops.runApproved(ops.vectors.login);
  const outcome = asLogin(out);

  if (outcome.kind !== "failed") assert.fail(`expected failed, got ${outcome.kind}`);
  assert.match(outcome.message, /output suppressed/);
  assert.deepEqual(kills, ["SIGKILL"]);
  assert.ok(!Object.hasOwn(outcome, "stdout"));
});

test("bounded output: the cap is shared across stdout and stderr", async () => {
  const chunks = Array.from({ length: 40 }, () => "z".repeat(1024));
  const { ops, kills } = makeOps({ code: 0, stdout: chunks, stderr: chunks });
  const out = await ops.runApproved(ops.vectors.read.pods);

  assert.deepEqual(out, {
    kind: "read",
    resource: "pods",
    outcome: { kind: "output-limit", message: "kubectl output exceeded the cap; output suppressed" },
  });
  assert.deepEqual(kills, ["SIGKILL"]);
  assert.ok(!JSON.stringify(out).includes("zzzz"));
});

test("deadline bounds pipe drain when the child exits but streams never EOF", async () => {
  const { ops, kills, timers } = makeOps({
    code: 0,
    stdout: ["partial output"],
    stderr: ["partial error"],
    stall: true,
  });
  const pending = ops.check();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(timers.entries.length, 1);
  assert.equal(timers.entries[0].cancelled, false);
  timers.entries[0].fn();
  const out = await pending;

  assert.equal(out.kind, "timeout");
  assert.deepEqual(kills, ["SIGKILL"]);
  assert.equal(timers.entries[0].cancelled, true);
});

test("abort settles even when the child ignores kill and never exits", async () => {
  const { ops, kills, timers } = makeOps({ hang: true, ignoreKill: true, stall: true });
  const controller = new AbortController();
  const pending = ops.check({ signal: controller.signal });

  controller.abort();
  const out = await pending;

  assert.equal(out.kind, "cancelled");
  assert.deepEqual(kills, ["SIGKILL"]);
  assert.equal(timers.entries[0].cancelled, true);
});

test("a child error after the deadline is handled without an unhandled rejection", async () => {
  let rejectExit: (reason: Error) => void = () => {};
  const exited = new Promise<ChildExit>((_resolve, reject) => {
    rejectExit = reject;
  });
  const child: ChildHandle = {
    stdout: stalledStream(),
    stderr: stalledStream(),
    exited,
    kill() {},
  };
  const timers = fakeTimers();
  const ops = createOperations(CONFIG, { spawn: () => child, setTimer: timers.setTimer });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);

  try {
    const pending = ops.check();
    timers.entries[0].fn();
    assert.equal((await pending).kind, "timeout");

    rejectExit(new Error("late child error"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("normal completion clears its deadline", async () => {
  const { ops, timers } = makeOps({ code: 0, stdout: ["NAME\npod-a\n"] });
  const out = await ops.runApproved(ops.vectors.read.pods);
  const outcome = asRead(out);

  assert.equal(outcome.kind, "read");
  assert.equal(timers.entries.length, 1);
  assert.equal(timers.entries[0].cancelled, true);
});

test("invalid trusted config fails closed before any spawn", () => {
  const spawn: SpawnFn = () => {
    throw new Error("spawn must not be called");
  };
  const deps: OperationDeps = { spawn };
  const bad: readonly [string, TrustedCommandConfig][] = [
    ["relative preflight", { ...CONFIG, preflightPath: "bin/prod-kube-preflight" }],
    ["relative kubectl", { ...CONFIG, kubectlPath: "kubectl" }],
    ["relative cwd", { ...CONFIG, cwd: "pi/extensions" }],
    ["empty HOME", { ...CONFIG, env: { ...CONFIG.env, HOME: "" } }],
    ["missing PATH", { ...CONFIG, env: { ...CONFIG.env, PATH: undefined as never } }],
    [
      "NUL in cache",
      { ...CONFIG, env: { ...CONFIG.env, PROD_KUBE_PREFLIGHT_CACHE: "/tmp/a\0b" } },
    ],
  ];

  for (const [label, config] of bad) {
    assert.throws(
      () => createOperations(config, deps),
      (error) => error instanceof OperationError && error.code === "bad-config",
      label,
    );
  }
});

test("only pods and deployments are valid read resources", () => {
  assert.throws(
    () => buildReadArgv(CONFIG, "secrets" as ReadResource),
    (error) => error instanceof OperationError && error.code === "bad-resource",
  );
});
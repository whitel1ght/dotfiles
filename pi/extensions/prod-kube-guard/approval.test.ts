import assert from "node:assert/strict";
import test from "node:test";

import {
  APPROVAL_LINE,
  APPROVE_OPTION_TEXT,
  ApprovalError,
  CARD_SOURCE,
  DECLINE_OPTION_TEXT,
  MAX_TTL_MS,
  createApprovalGate,
  freezeRequest,
  type Card,
  type CardRef,
  type Deps,
  type FrozenRequest,
  type RetireStatus,
  type WaitResult,
} from "./approval.ts";

const ARGV = [
  "kubectl",
  "--context",
  "prod01",
  "--namespace",
  "duploservices-prod01",
  "get",
  "pods",
];

type Calls = {
  file: { card: Card; signal: AbortSignal }[];
  wait: { id: string; signal: AbortSignal }[];
  retire: { id: string; reason: string }[];
  run: { argv: readonly string[]; signal: AbortSignal }[];
  retireFailures: { id: string; reason: string }[];
};

type Harness = {
  gate: ReturnType<typeof createApprovalGate>;
  calls: Calls;
  clock: { t: number };
  cardId: string;
};

type HarnessOptions = {
  cardId?: string;
  wait?: (id: string, signal: AbortSignal) => Promise<WaitResult>;
  fileCard?: (card: Card, signal: AbortSignal) => Promise<CardRef>;
  retire?: (id: string, reason: string) => Promise<void>;
  run?: (argv: readonly string[], signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
  setTimer?: (ms: number, fn: () => void) => () => void;
  onRetireFailure?: (id: string, reason: string) => void;
};

let cardSeq = 0;

function nextCardId(): string {
  cardSeq += 1;
  return `D-${10_000 + cardSeq}`;
}

function harness(opts: HarnessOptions = {}): Harness {
  const calls: Calls = { file: [], wait: [], retire: [], run: [], retireFailures: [] };
  const clock = { t: 1_000 };
  const cardId = opts.cardId ?? nextCardId();
  const deps: Deps = {
    now: opts.now ?? (() => clock.t),
    fileCard: (card, signal) => {
      calls.file.push({ card, signal });
      return opts.fileCard
        ? opts.fileCard(card, signal)
        : Promise.resolve({ id: cardId });
    },
    wait: (id, signal) => {
      calls.wait.push({ id, signal });
      return opts.wait
        ? opts.wait(id, signal)
        : Promise.resolve({ cardId: id, code: 0, stdout: `${APPROVAL_LINE}\n` });
    },
    retire: (id, reason) => {
      calls.retire.push({ id, reason });
      return opts.retire ? opts.retire(id, reason) : Promise.resolve();
    },
    run: (argv, signal) => {
      calls.run.push({ argv, signal });
      return opts.run ? opts.run(argv, signal) : Promise.resolve("ran");
    },
    setTimer: opts.setTimer,
    onRetireFailure: (id, reason) => {
      calls.retireFailures.push({ id, reason });
      opts.onRetireFailure?.(id, reason);
    },
  };
  return { gate: createApprovalGate(deps), calls, clock, cardId };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function code(expected: string) {
  return (error: unknown) => error instanceof ApprovalError && error.code === expected;
}

function assertBase(
  out: { cardId: string | null; launched: boolean; retire: RetireStatus },
  cardId: string | null,
  launched: boolean,
  retire: RetireStatus,
): void {
  assert.equal(out.cardId, cardId);
  assert.equal(out.launched, launched);
  assert.equal(out.retire, retire);
}

test("the documented approval line and options are exact", () => {
  assert.equal(APPROVAL_LINE, `answered: 1 — ${APPROVE_OPTION_TEXT}`);
  assert.equal(APPROVAL_LINE, "answered: 1 — The agent runs the exact command once");
  for (const text of [APPROVE_OPTION_TEXT, DECLINE_OPTION_TEXT]) {
    assert.match(text, /^The agent /);
    assert.doesNotMatch(text, /\b(?:I|me|my|mine|we|our|ours|us)\b/i);
  }
});

test("caller-supplied option text is validated and shown on the card", () => {
  const req = freezeRequest({
    argv: ["kubectl"], ttlMs: 1_000,
    approveText: "The agent runs read-only dev01 scripts in this session",
    declineText: "The agent does not run them",
  }, 0, 1);
  assert.equal(req.card.options[0], "The agent runs read-only dev01 scripts in this session");
  assert.equal(req.card.options[1], "The agent does not run them");
  for (const bad of ["", "x".repeat(121), "caf\u00e9", "line\nbreak", 3]) {
    assert.throws(
      () => freezeRequest({ argv: ["kubectl"], ttlMs: 1_000, approveText: bad } as never, 0, 1),
      code("bad-option"),
    );
  }
});

test("the card shows a lossless JSON argv vector, not shell-quoted text", () => {
  const argv = ["kubectl", "get", "pods --all", "it's", "a\\b", "[x]", " lead"];
  const req = freezeRequest({ argv, ttlMs: 1_000 }, 1_000, 7);

  assert.ok(Object.isFrozen(req.argv));
  assert.ok(req.card.context.includes(JSON.stringify(argv)));
  assert.match(req.card.context, /decoded array elements are exactly what the runner receives/);
  assert.equal(req.stagedAt, 1_000);
  assert.equal(req.expiresAt, 2_000);
  assert.doesNotMatch(req.card.context, /Exact command \(frozen argv; no stdin, no shell\)/);
});

test("the card states no author, no authentication and no sandbox", () => {
  const req = freezeRequest({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 }, 0, 1);
  assert.match(req.card.context, /records the selected option, not an author/);
  assert.match(req.card.context, /not authentication and not a sandbox/);
  assert.match(req.card.context, /does not enforce no-shell\/no-stdin/);
  assert.equal(req.card.options[0], APPROVE_OPTION_TEXT);
  assert.equal(req.card.options[1], DECLINE_OPTION_TEXT);
  assert.equal(req.card.source, CARD_SOURCE);
});

test("optional note is bounded printable ASCII and unknown keys remain rejected", () => {
  const base = { argv: ["kubectl"], ttlMs: 1_000 };
  assert.match(freezeRequest({ ...base, note: "x".repeat(256) }, 0, 1).card.context, /x{256}/);
  for (const note of ["café", "line\nbreak", "x".repeat(257), 3, null]) {
    assert.throws(() => freezeRequest({ ...base, note } as never, 0, 1), code("bad-note"));
  }
  assert.throws(() => freezeRequest({ ...base, note: "ok", extra: true } as never, 0, 1), code("unsupported-input"));
});

test("argv is fixed printable ASCII; control, bidi, non-ASCII and unknown keys are refused", async () => {
  for (const bad of [
    ["a\tb"],
    ["a\u001b[8mhidden"],
    ["x\u202Egnp.exe"],
    ["x\u2028y"],
    ["a\nb"],
    ["a\rb"],
    ["a\0b"],
    ["caf\u00e9"],
  ]) {
    assert.throws(
      () => freezeRequest({ argv: bad, ttlMs: 1_000 }, 0, 1),
      code("bad-argv"),
      JSON.stringify(bad),
    );
  }

  const h = harness();
  for (const bad of [
    { argv: ["kubectl"], ttlMs: 1_000, env: { A: "1" } },
    { argv: ["kubectl"], ttlMs: 1_000, cwd: "/" },
    { argv: ["kubectl"], ttlMs: 1_000, args: [] },
    { argv: ["kubectl"], ttlMs: 1_000, executable: "sh" },
    { argv: ["kubectl"], ttlMs: 1_000, stdin: "" },
    { argv: ["kubectl"], ttlMs: 1_000, shell: true },
    { argv: ["kubectl"], ttlMs: 1_000, script: "print(1)" },
    { argv: ["kubectl"], ttlMs: 1_000, command: "kubectl get pods" },
  ]) {
    await assert.rejects(() => h.gate.request(bad as never), code("unsupported-input"));
  }
  assert.equal(h.calls.file.length, 0);
  assert.equal(h.gate.current(), null);

  assert.throws(() => freezeRequest({ argv: [], ttlMs: 1_000 }, 0, 1), code("bad-argv"));
  assert.throws(() => freezeRequest({ argv: [""], ttlMs: 1_000 }, 0, 1), code("bad-argv"));
  assert.throws(
    () => freezeRequest({ argv: "kubectl" as never, ttlMs: 1_000 }, 0, 1),
    code("bad-argv"),
  );
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_TTL_MS + 1]) {
    assert.throws(
      () => freezeRequest({ argv: ["kubectl"], ttlMs }, 0, 1),
      code("bad-ttl"),
      String(ttlMs),
    );
  }
});

test("happy path files one card, waits on its id, runs frozen argv once, retires once", async () => {
  const h = harness();
  const argv = [...ARGV];
  const decision = h.gate.request({ argv, ttlMs: 1_000 });
  argv[1] = "delete";
  argv.push("--all");

  const out = await decision;

  assert.equal(out.kind, "ran");
  if (out.kind !== "ran") return;
  assertBase(out, h.cardId, true, "retired");
  assert.deepEqual(out.argv, ARGV);
  assert.deepEqual(h.calls.run[0].argv, ARGV);
  assert.equal(h.calls.file.length, 1);
  assert.ok(h.calls.file[0].card.context.includes(JSON.stringify(ARGV)));
  assert.doesNotMatch(h.calls.file[0].card.context, /delete|--all/);
  assert.deepEqual(h.calls.wait.map((w) => w.id), [h.cardId]);
  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "ran" }]);
  assert.equal(h.gate.current(), null);
});

test("own-words answers, notes, option 2, altered text, CRLF and extra lines refuse", async () => {
  const cases: { name: string; make: (id: string) => WaitResult }[] = [
    { name: "own words", make: (id) => ({ cardId: id, code: 0, stdout: "go ahead\n" }) },
    {
      name: "option 2",
      make: (id) => ({ cardId: id, code: 0, stdout: `answered: 2 — ${DECLINE_OPTION_TEXT}\n` }),
    },
    {
      name: "note suffix",
      make: (id) => ({
        cardId: id,
        code: 0,
        stdout: `${APPROVAL_LINE}\nnote: also reset it\n`,
      }),
    },
    {
      name: "altered text",
      make: (id) => ({
        cardId: id,
        code: 0,
        stdout: "answered: 1 — The agent runs the exact command twice\n",
      }),
    },
    { name: "extra line", make: (id) => ({ cardId: id, code: 0, stdout: `${APPROVAL_LINE}\n\n` }) },
    { name: "CRLF", make: (id) => ({ cardId: id, code: 0, stdout: `${APPROVAL_LINE}\r\n` }) },
    { name: "leading space", make: (id) => ({ cardId: id, code: 0, stdout: ` ${APPROVAL_LINE}\n` }) },
  ];

  for (const c of cases) {
    const h = harness({ wait: async (id) => c.make(id) });
    const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, "refused", c.name);
    if (out.kind !== "refused") continue;
    assert.equal(out.reason, "not-option-1", c.name);
    assertBase(out, h.cardId, false, "retired");
    assert.equal(h.calls.run.length, 0, c.name);
    assert.equal(h.calls.retire.length, 1, c.name);
  }
});

test("the documented line is accepted with or without one final newline", async () => {
  for (const stdout of [APPROVAL_LINE, `${APPROVAL_LINE}\n`]) {
    const h = harness({ wait: async (id) => ({ cardId: id, code: 0, stdout }) });
    const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, "ran", stdout);
    assert.equal(h.calls.run.length, 1);
  }
});

test("odd wait exits and non-integer codes refuse or fail closed", async () => {
  for (const value of [1, 3, 4, 5, null]) {
    const h = harness({
      wait: async (id) => ({ cardId: id, code: value, stdout: `${APPROVAL_LINE}\n` }),
    });
    const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, "refused", `code ${String(value)}`);
    if (out.kind === "refused") assert.equal(out.reason, "nonzero-exit");
    assert.equal(h.calls.run.length, 0);
  }

  for (const value of ["0", 0.5, undefined]) {
    const h = harness({
      wait: async (id) =>
        ({ cardId: id, code: value, stdout: `${APPROVAL_LINE}\n` }) as never,
    });
    const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, "cancelled", `code ${String(value)}`);
    if (out.kind === "cancelled") assert.equal(out.reason, "wait-failed");
    assert.equal(h.calls.run.length, 0);
  }
});

test("the answer must be bound to the exact card id", async () => {
  const wrong = harness({
    wait: async (id) => ({ cardId: id === "D-1" ? "D-2" : "D-999999", code: 0, stdout: `${APPROVAL_LINE}\n` }),
  });
  const out = await wrong.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.equal(out.reason, "wrong-card");
  assert.equal(wrong.calls.run.length, 0);

  const missing = harness({
    wait: async () => ({ code: 0, stdout: `${APPROVAL_LINE}\n` }) as never,
  });
  const missingOut = await missing.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(missingOut.kind, "cancelled");
  if (missingOut.kind === "cancelled") assert.equal(missingOut.reason, "wait-failed");
  assert.equal(missing.calls.run.length, 0);
});

test("the lease is counted from staging, so slow filing cannot refresh it", async () => {
  for (const [advance, expected] of [
    [999, "ran"],
    [1_000, "refused"],
    [1_001, "refused"],
  ] as const) {
    let h: Harness;
    h = harness({
      fileCard: async () => {
        h.clock.t += advance;
        return { id: h.cardId };
      },
    });
    const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, expected, `advance ${advance}`);
    if (expected === "refused" && out.kind === "refused") {
      assert.equal(out.reason, "expired");
      assert.equal(h.calls.run.length, 0);
      assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "expired" }]);
    } else {
      assert.equal(h.calls.run.length, 1);
    }
  }
});

test("an answer that arrives after the lease expires is refused", async () => {
  let h: Harness;
  h = harness({
    wait: async (id) => {
      h.clock.t += 5_000;
      return { cardId: id, code: 0, stdout: `${APPROVAL_LINE}\n` };
    },
  });
  const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.equal(out.reason, "expired");
  assert.equal(h.calls.run.length, 0);
  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "expired" }]);
});

test("malformed, missing and synchronously throwing wait adapters never run or stick", async () => {
  const cases: { name: string; wait: (id: string) => Promise<WaitResult> | WaitResult }[] = [
    { name: "null", wait: () => null as never },
    { name: "empty object", wait: () => ({}) as never },
    { name: "missing stdout", wait: (id) => ({ cardId: id, code: 0 }) as never },
    { name: "non-string stdout", wait: (id) => ({ cardId: id, code: 0, stdout: 5 }) as never },
    { name: "missing cardId", wait: () => ({ code: 0, stdout: `${APPROVAL_LINE}\n` }) as never },
    {
      name: "sync throw",
      wait: () => {
        throw new Error("wait threw");
      },
    },
    { name: "rejected", wait: () => Promise.reject(new Error("wait rejected")) },
  ];

  for (const c of cases) {
    const h = harness({ wait: (id) => c.wait(id) as Promise<WaitResult> });
    const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, "cancelled", c.name);
    if (out.kind === "cancelled") assert.equal(out.reason, "wait-failed", c.name);
    assertBase(out, h.cardId, false, "retired");
    assert.equal(h.calls.run.length, 0, c.name);
    assert.equal(h.calls.retire.length, 1, c.name);
    assert.equal(h.gate.current(), null, c.name);

    // The same gate is reusable after the malformed answer.
    const again = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.notEqual(again.kind, "ran", c.name);
  }
});

test("malformed, throwing and invalid-id card adapters fail closed without orphaning silently", async () => {
  const syncThrow = harness({
    fileCard: (() => {
      throw new Error("add threw");
    }) as never,
  });
  let out = await syncThrow.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "error");
  if (out.kind === "error") assert.equal(out.reason, "card-failed");
  assertBase(out, null, false, "not-needed");
  assert.equal(syncThrow.calls.wait.length, 0);
  assert.equal(syncThrow.calls.run.length, 0);
  assert.equal(syncThrow.calls.retire.length, 0);
  assert.equal(syncThrow.gate.current(), null);

  const rejected = harness({ fileCard: () => Promise.reject(new Error("add failed")) });
  out = await rejected.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "error");
  assertBase(out, null, false, "not-needed");

  const noId = harness({ fileCard: async () => ({ id: 5 }) as never });
  out = await noId.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "error");
  assertBase(out, null, false, "not-needed");
  assert.equal(noId.calls.retire.length, 0);

  for (const badId of ["D-01", "7", "D-7x"]) {
    const h = harness({ cardId: badId });
    out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
    assert.equal(out.kind, "error", badId);
    assertBase(out, null, false, "retired");
    assert.deepEqual(h.calls.retire, [{ id: badId, reason: "invalid-id" }], badId);
    assert.equal(h.calls.wait.length, 0, badId);
    assert.equal(h.calls.run.length, 0, badId);
    assert.equal(h.gate.current(), null, badId);
  }
});

test("an unreadable clock refuses before filing", async () => {
  const throws = harness({
    now: () => {
      throw new Error("no clock");
    },
  });
  await assert.rejects(
    () => throws.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 }),
    code("bad-clock"),
  );
  assert.equal(throws.calls.file.length, 0);
  assert.equal(throws.gate.current(), null);

  const nan = harness({ now: () => Number.NaN });
  await assert.rejects(
    () => nan.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 }),
    code("bad-clock"),
  );

  let reads = 0;
  const h = harness({
    now: () => {
      reads += 1;
      if (reads <= 2) return 1_000;
      throw new Error("clock broke after filing");
    },
  });
  const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.equal(out.reason, "expired");
  assert.equal(h.calls.file.length, 1);
  assert.equal(h.calls.run.length, 0);

  let earlyReads = 0;
  const early = harness({
    now: () => {
      earlyReads += 1;
      return earlyReads === 1 ? 1_000 : 2_000;
    },
  });
  const earlyOut = await early.gate.request({
    argv: ["kubectl", "get", "pods"],
    ttlMs: 1_000,
  });
  assert.equal(earlyOut.kind, "cancelled");
  if (earlyOut.kind === "cancelled") assert.equal(earlyOut.reason, "expired");
  assert.equal(early.calls.file.length, 0);
  assert.equal(early.calls.run.length, 0);
});

test("only one request may be active, and current() reflects waiting then launch", async () => {
  const h = harness({ wait: () => new Promise<WaitResult>(() => {}) });
  const first = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  assert.ok(h.gate.current());
  await assert.rejects(
    () => h.gate.request({ argv: ["kubectl", "get", "deployments"], ttlMs: 1_000 }),
    code("busy"),
  );
  h.gate.cancel();
  const out = await first;
  assert.equal(out.kind, "cancelled");
  assert.equal(h.gate.current(), null);
});

test("only one request may be active across gate instances, and cancel is owner-scoped", async () => {
  const h1 = harness({ wait: () => new Promise<WaitResult>(() => {}) });
  const h2 = harness();
  const first = h1.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();

  await assert.rejects(
    () => h2.gate.request({ argv: ["kubectl", "get", "deployments"], ttlMs: 1_000 }),
    code("busy"),
  );
  assert.equal(h2.gate.current(), null);
  h2.gate.cancel("switched");
  assert.ok(h1.gate.current());

  h1.gate.cancel();
  const out = await first;
  assert.equal(out.kind, "cancelled");
  assert.equal(h1.calls.run.length, 0);
});

test("cancel while waiting refuses the run and retires exactly once", async () => {
  const h = harness({ wait: () => new Promise<WaitResult>(() => {}) });
  const decision = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  h.gate.cancel("cancelled");
  const out = await decision;
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "cancelled");
  assertBase(out, h.cardId, false, "retired");
  assert.equal(h.calls.run.length, 0);
  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "cancelled" }]);
});

test("an external abort settles a hanging wait and cleans up once", async () => {
  const controller = new AbortController();
  const h = harness({
    wait: (_id, signal) =>
      new Promise<WaitResult>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  const decision = h.gate.request(
    { argv: ["kubectl", "get", "pods"], ttlMs: 60_000 },
    { signal: controller.signal },
  );
  await tick();
  controller.abort();
  const out = await decision;
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "aborted");
  assertBase(out, h.cardId, false, "retired");
  assert.equal(h.calls.run.length, 0);
  assert.equal(h.calls.retire.length, 1);
});

test("an already-aborted signal files nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const h = harness();
  const out = await h.gate.request(
    { argv: ["kubectl", "get", "pods"], ttlMs: 1_000 },
    { signal: controller.signal },
  );
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "aborted");
  assertBase(out, null, false, "not-needed");
  assert.equal(h.calls.file.length, 0);
  assert.equal(h.calls.retire.length, 0);
});

test("cancel during filing settles promptly and retires a late card id once", async () => {
  let resolveFile!: (ref: CardRef) => void;
  let fileCalls = 0;
  let h: Harness;
  h = harness({
    fileCard: () => {
      fileCalls += 1;
      if (fileCalls === 1) {
        return new Promise<CardRef>((resolve) => {
          resolveFile = resolve;
        });
      }
      return Promise.resolve({ id: h.cardId });
    },
  });

  const decision = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  assert.ok(h.gate.current());
  h.gate.cancel("switched");
  const out = await decision;
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "switched");
  assertBase(out, null, false, "not-needed");
  assert.equal(h.calls.file.length, 1);
  assert.equal(h.calls.wait.length, 0);
  assert.equal(h.calls.run.length, 0);
  assert.equal(h.calls.retire.length, 0);
  assert.equal(h.gate.current(), null);

  resolveFile({ id: h.cardId });
  await tick();
  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "switched" }]);

  // The gate is reusable; the late id is now marked used.
  const second = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(second.kind, "refused");
  if (second.kind === "refused") assert.equal(second.reason, "duplicate-card");
  assert.equal(h.calls.run.length, 0);
});

test("a late retire failure after cancellation is reported, not hidden", async () => {
  let resolveFile!: (ref: CardRef) => void;
  const h = harness({
    fileCard: () =>
      new Promise<CardRef>((resolve) => {
        resolveFile = resolve;
      }),
    retire: () => Promise.reject(new Error("close failed")),
  });

  const decision = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  h.gate.cancel("switched");
  await decision;
  resolveFile({ id: h.cardId });
  await tick();
  await tick();

  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "switched" }]);
  assert.deepEqual(h.calls.retireFailures, [{ id: h.cardId, reason: "switched" }]);
});

test("switch cancels the old wait, then a new request runs once", async () => {
  let first = true;
  const h = harness({
    wait: (id) =>
      first
        ? new Promise<WaitResult>(() => {})
        : Promise.resolve({ cardId: id, code: 0, stdout: `${APPROVAL_LINE}\n` }),
    fileCard: (() => {
      let n = 0;
      return async () => {
        n += 1;
        return { id: n === 1 ? h.cardId : nextCardId() };
      };
    })(),
  });
  const decision1 = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  first = false;
  h.gate.cancel("switched");
  const out1 = await decision1;
  assert.equal(out1.kind, "cancelled");
  if (out1.kind === "cancelled") assert.equal(out1.reason, "switched");

  const out2 = await h.gate.request({ argv: ["kubectl", "get", "deployments"], ttlMs: 60_000 });
  assert.equal(out2.kind, "ran");
  assert.equal(h.calls.run.length, 1);
  assert.deepEqual(h.calls.run[0].argv, ["kubectl", "get", "deployments"]);
  assert.deepEqual(
    h.calls.retire.map((r) => r.reason),
    ["switched", "ran"],
  );
});

test("the internal timer and the default timer both bound a hanging wait", async () => {
  const fake = harness({
    wait: () => new Promise<WaitResult>(() => {}),
    setTimer: (_ms, fn) => {
      queueMicrotask(fn);
      return () => {};
    },
  });
  let out = await fake.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "expired");
  assert.equal(fake.calls.run.length, 0);
  assert.deepEqual(fake.calls.retire, [{ id: fake.cardId, reason: "expired" }]);

  const real = harness({ wait: () => new Promise<WaitResult>(() => {}) });
  out = await real.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 10 });
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "expired");
  assert.equal(real.calls.run.length, 0);
});

test("a throwing timer fails closed and still retires", async () => {
  const h = harness({
    wait: () => new Promise<WaitResult>(() => {}),
    setTimer: () => {
      throw new Error("no timer");
    },
  });
  const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "wait-failed");
  assertBase(out, h.cardId, false, "retired");
  assert.equal(h.calls.run.length, 0);
});

test("run failure cleans up once and reports the launched run", async () => {
  const h = harness({
    run: () => Promise.reject(new Error("executor failed")),
  });
  const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "error");
  if (out.kind === "error") assert.equal(out.reason, "run-failed");
  assertBase(out, h.cardId, true, "retired");
  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "run-failed" }]);
  assert.equal(h.gate.current(), null);
  assert.equal(h.calls.run.length, 1);
});

test("cancel during run settles as cancelled and reports that the runner launched", async () => {
  const h = harness({ run: () => new Promise(() => {}) });
  const decision = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  h.gate.cancel("cancelled");
  const out = await decision;
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "cancelled");
  assertBase(out, h.cardId, true, "retired");
  assert.equal(h.calls.run.length, 1);
  assert.deepEqual(h.calls.retire, [{ id: h.cardId, reason: "cancelled" }]);
});

test("a run that honors abort is cancelled, not reported as run-failed", async () => {
  const h = harness({
    run: (_argv, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  const decision = h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 60_000 });
  await tick();
  h.gate.cancel("cancelled");
  const out = await decision;
  assert.equal(out.kind, "cancelled");
  if (out.kind === "cancelled") assert.equal(out.reason, "cancelled");
  assertBase(out, h.cardId, true, "retired");
});

test("the snapshot is consumed before the injected runner is called", async () => {
  let h: Harness;
  let seen: FrozenRequest | null | undefined;
  h = harness({
    run: async () => {
      seen = h.gate.current();
      await assert.rejects(
        () => h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 }),
        code("busy"),
      );
      return "ok";
    },
  });
  const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "ran");
  assert.equal(seen, null);
  assert.equal(h.gate.current(), null);
});

test("a duplicate card id is not reused, even across gate instances", async () => {
  const shared = nextCardId();
  const h1 = harness({ cardId: shared });
  const out1 = await h1.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out1.kind, "ran");
  assert.equal(h1.calls.run.length, 1);

  const h2 = harness({ cardId: shared });
  const out2 = await h2.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out2.kind, "refused");
  if (out2.kind === "refused") assert.equal(out2.reason, "duplicate-card");
  assertBase(out2, shared, false, "retired");
  assert.equal(h2.calls.run.length, 0);
  assert.deepEqual(h2.calls.retire, [{ id: shared, reason: "duplicate-card" }]);
});

test("a failed retire is surfaced and does not cause a second run", async () => {
  const h = harness({
    retire: () => Promise.reject(new Error("close failed")),
  });
  const out = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(out.kind, "ran");
  assertBase(out, h.cardId, true, "retire-failed");
  assert.equal(h.calls.run.length, 1);
  assert.equal(h.calls.retire.length, 1);
  assert.deepEqual(h.calls.retireFailures, [{ id: h.cardId, reason: "ran" }]);
});

test("a refused request does not stick the gate", async () => {
  const h = harness({
    wait: async (id) => ({ cardId: id, code: 0, stdout: "answered in your own words\n" }),
  });
  const first = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(first.kind, "refused");
  const second = await h.gate.request({ argv: ["kubectl", "get", "pods"], ttlMs: 1_000 });
  assert.equal(second.kind, "refused");
  assert.equal(h.calls.run.length, 0);
  assert.equal(h.calls.file.length, 2);
});
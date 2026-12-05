import assert from "node:assert/strict";
import test from "node:test";

import {
  DeckError,
  createDecideAdapter,
  type DeckCard,
  type DeckChild,
  type DeckErrorCode,
  type DeckExit,
  type DeckSpawnSpec,
  type DecideAdapterConfig,
} from "./deck.ts";

const BIN = "/trusted/bin/decide";

const CARD: DeckCard = {
  question: "Run this exact command once?",
  options: ["Yes, run it", "No, do not run it"],
  context: "# Context\n\nMarkdown **here**.\n",
  source: "prod-kube-guard",
};

type FakeOptions = {
  readonly stdout?: readonly string[];
  readonly stderr?: readonly string[];
  readonly code?: number | null;
  readonly signal?: string | null;
  /** Never resolves its exit until `kill` is called. */
  readonly hanging?: boolean;
  /** Ignores `kill`; only the adapter's settle bound can finish the call. */
  readonly ignoreKill?: boolean;
  /** Rejects `exited` late (after a kill), to prove the rejection is handled. */
  readonly rejectExitAfterKill?: boolean;
  /** Yields stdout chunks, then never ends the stream. */
  readonly stdoutHangs?: boolean;
  /** Yields stderr chunks, then never ends the stream. */
  readonly stderrHangs?: boolean;
};

type Fake = {
  readonly child: DeckChild;
  stdin(): string;
  ended(): boolean;
  killed(): readonly string[];
  exit(exit: DeckExit): void;
};

function textParts(items: readonly string[], hang = false): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  return (async function* () {
    for (const item of items) yield encoder.encode(item);
    if (hang) await new Promise<void>(() => {});
  })();
}

function fake(opts: FakeOptions = {}): Fake {
  let stdin = "";
  let ended = false;
  const killed: string[] = [];
  let settled = false;
  let resolveExit!: (exit: DeckExit) => void;
  let rejectExit!: (error: Error) => void;
  const exited = new Promise<DeckExit>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  const resolveOnce = (exit: DeckExit) => {
    if (settled) return;
    settled = true;
    resolveExit(exit);
  };
  const rejectOnce = (error: Error) => {
    if (settled) return;
    settled = true;
    rejectExit(error);
  };
  const child: DeckChild = {
    stdout: textParts(opts.stdout ?? [], opts.stdoutHangs ?? false),
    stderr: textParts(opts.stderr ?? [], opts.stderrHangs ?? false),
    exited,
    write: (chunk) => {
      stdin += chunk;
    },
    end: () => {
      ended = true;
    },
    kill: (signal) => {
      killed.push(signal ?? "SIGKILL");
      if (opts.rejectExitAfterKill) {
        setTimeout(() => rejectOnce(new Error("late exit rejection")), 0);
        return;
      }
      if (opts.ignoreKill) return;
      resolveOnce({ code: null, signal: signal ?? "SIGKILL" });
    },
  };
  if (!opts.hanging && !opts.ignoreKill && !opts.rejectExitAfterKill) {
    queueMicrotask(() =>
      resolveOnce({
        code: opts.code === undefined ? 0 : opts.code,
        signal: opts.signal ?? null,
      }),
    );
  }
  return {
    child,
    stdin: () => stdin,
    ended: () => ended,
    killed: () => killed,
    exit: (exit) => resolveOnce(exit),
  };
}

type Timer = { readonly ms: number; readonly fn: () => void; cleared: boolean };

type Harness = {
  readonly adapter: ReturnType<typeof createDecideAdapter>;
  readonly specs: DeckSpawnSpec[];
  readonly timers: Timer[];
};

function setup(
  spawn: (spec: DeckSpawnSpec, index: number) => DeckChild,
  overrides: Partial<DecideAdapterConfig> = {},
): Harness {
  const specs: DeckSpawnSpec[] = [];
  const timers: Timer[] = [];
  const adapter = createDecideAdapter({
    decideBin: BIN,
    spawn: (spec) => {
      specs.push(spec);
      return spawn(spec, specs.length - 1);
    },
    setTimer: (ms, fn) => {
      const timer: Timer = { ms, fn, cleared: false };
      timers.push(timer);
      return () => {
        timer.cleared = true;
      };
    },
    ...overrides,
  });
  return { adapter, specs, timers };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function errCode(expected: DeckErrorCode) {
  return (error: unknown) => error instanceof DeckError && error.code === expected;
}

function errWith(expected: DeckErrorCode, cardId: string | null, orphanPossible: boolean) {
  return (error: unknown) => {
    assert.ok(error instanceof DeckError);
    assert.equal(error.code, expected);
    assert.equal(error.cardId, cardId);
    assert.equal(error.orphanPossible, orphanPossible);
    return true;
  };
}

// ---------------------------------------------------------------------------
// Config and card validation
// ---------------------------------------------------------------------------

test("config requires an absolute, control-free, trusted binary", () => {
  for (const decideBin of ["decide", "./decide", "", "/trusted/decide\n", "/trusted/\0decide"]) {
    assert.throws(
      () => createDecideAdapter({ decideBin }),
      errCode("bad-config"),
      `expected ${JSON.stringify(decideBin)} to be refused`,
    );
  }
  assert.throws(
    () => createDecideAdapter({ decideBin: BIN, waitTimeoutSeconds: 10, waitDeadlineMs: 10_000 }),
    errCode("bad-config"),
  );
  assert.throws(
    () => createDecideAdapter({ decideBin: BIN, fileDeadlineMs: 0 }),
    errCode("bad-config"),
  );
});

test("env is optional, trusted and passed through to every CLI spawn", async () => {
  const env = { DECISIONS_DIR: "/trusted/decisions" };
  const file = fake({ stdout: ["D-7\n"] });
  const h = setup(() => file.child, { env });
  await h.adapter.fileCard(CARD);
  assert.deepEqual(h.specs[0].env, env);

  const waited = setup(() => fake({ code: 3 }).child, { env });
  await waited.adapter.wait("D-7");
  assert.deepEqual(waited.specs[0].env, env);

  const retired = setup(() => fake({ code: 0 }).child, { env });
  await retired.adapter.retire("D-7", "ran");
  assert.deepEqual(
    retired.specs.map((spec) => spec.env),
    [env, env],
  );

  const plain = setup(() => fake({ stdout: ["D-7\n"] }).child);
  await plain.adapter.fileCard(CARD);
  assert.equal(plain.specs[0].env, undefined);
});

test("env refuses anything that is not a trusted string map", () => {
  const bad: unknown[] = [
    null,
    [],
    { DECISIONS_DIR: 5 },
    { "BAD\0KEY": "x" },
    { "A=B": "x" },
    { DECISIONS_DIR: "bad\0value" },
  ];
  for (const env of bad) {
    assert.throws(
      () => createDecideAdapter({ decideBin: BIN, env: env as Record<string, string> }),
      errCode("bad-config"),
      `expected ${JSON.stringify(env)} to be refused`,
    );
  }
});

test("fileCard refuses malformed cards before spawning anything", async () => {
  const h = setup(() => {
    throw new Error("must not spawn");
  });
  const bad: unknown[] = [
    null,
    [],
    { ...CARD, options: ["only one"] },
    { ...CARD, options: Array.from({ length: 10 }, (_, i) => `option ${i}`) },
    { ...CARD, options: ["", "no"] },
    { ...CARD, question: "" },
    { ...CARD, question: "two\nlines" },
    { ...CARD, source: "bad\rline" },
    { ...CARD, context: "bad\0context" },
    { ...CARD, context: 5 },
  ];
  for (const card of bad) {
    await assert.rejects(() => h.adapter.fileCard(card as DeckCard), errCode("bad-card"));
  }
  assert.equal(h.specs.length, 0);
});

// ---------------------------------------------------------------------------
// fileCard
// ---------------------------------------------------------------------------

test("fileCard passes question, options and source as argv and Markdown on stdin", async () => {
  const f = fake({ stdout: ["D-7\n"] });
  const h = setup(() => f.child);

  assert.deepEqual(await h.adapter.fileCard(CARD), { id: "D-7" });
  assert.equal(h.specs.length, 1);
  assert.deepEqual(h.specs[0].argv, [
    BIN,
    "add",
    "--question=Run this exact command once?",
    "--option=Yes, run it",
    "--option=No, do not run it",
    "--source=prod-kube-guard",
  ]);
  assert.equal(h.specs[0].shell, false);
  assert.equal(h.specs[0].stdin, "pipe");
  assert.equal(h.specs[0].stdout, "pipe");
  assert.equal(h.specs[0].stderr, "pipe");
  assert.equal(f.stdin(), CARD.context);
  assert.equal(f.ended(), true);
  assert.equal(h.timers[0].ms, 5_000);
  assert.equal(h.timers[0].cleared, true);
});

test("fileCard parses D-n strictly, allowing only one final newline", async () => {
  const cases: Array<[string, string | null]> = [
    ["D-7\n", "D-7"],
    ["D-7", "D-7"],
    ["D-123\n", "D-123"],
    ["D-7\n\n", null],
    [" D-7\n", null],
    ["D-7 \n", null],
    ["D-7\t\n", null],
    ["D-07\n", null],
    ["D-0\n", null],
    ["D-\n", null],
    ["D-7\r\n", null],
    ["D-7\nextra\n", null],
    ["D-7 123\n", null],
    ["7\n", null],
    ["", null],
  ];
  for (const [stdout, expected] of cases) {
    const h = setup(() => fake({ stdout: [stdout] }).child);
    if (expected === null) {
      await assert.rejects(
        () => h.adapter.fileCard(CARD),
        errCode("bad-id"),
        `expected ${JSON.stringify(stdout)} to be refused`,
      );
    } else {
      assert.deepEqual(await h.adapter.fileCard(CARD), { id: expected });
    }
  }
});

test("fileCard discloses an unavoidable orphan for an unusable successful id", async () => {
  const h = setup(() => fake({ stdout: ["not-an-id\n"] }).child);
  await assert.rejects(() => h.adapter.fileCard(CARD), errWith("bad-id", null, true));
});

test("fileCard abort after printing the id surfaces that id for late cleanup", async () => {
  const f = fake({ stdout: ["D-7\n"], hanging: true });
  const h = setup(() => f.child);
  const controller = new AbortController();

  const pending = h.adapter.fileCard(CARD, controller.signal);
  await tick();
  controller.abort();

  await assert.rejects(pending, errWith("aborted", "D-7", false));
  assert.deepEqual(f.killed(), ["SIGKILL"]);
});

test("fileCard abort before an id discloses that an orphan may exist", async () => {
  const f = fake({ hanging: true });
  const h = setup(() => f.child);
  const controller = new AbortController();

  const pending = h.adapter.fileCard(CARD, controller.signal);
  await tick();
  controller.abort();

  await assert.rejects(pending, errWith("aborted", null, true));
});

test("fileCard deadline after an id surfaces it; before an id discloses an orphan", async () => {
  const withId = fake({ stdout: ["D-7\n"], hanging: true });
  const h1 = setup(() => withId.child);
  const pending1 = h1.adapter.fileCard(CARD);
  await tick();
  h1.timers[0].fn();
  await assert.rejects(pending1, errWith("timeout", "D-7", false));

  const withoutId = fake({ hanging: true });
  const h2 = setup(() => withoutId.child);
  const pending2 = h2.adapter.fileCard(CARD);
  await tick();
  h2.timers[0].fn();
  await assert.rejects(pending2, errWith("timeout", null, true));
});

test("fileCard hard-bounds a child that never closes and keeps the id it already printed", async () => {
  const f = fake({ stdout: ["D-7\n"], stdoutHangs: true, ignoreKill: true });
  const h = setup(() => f.child);
  const pending = h.adapter.fileCard(CARD);
  await tick();

  h.timers[0].fn();
  assert.equal(h.timers.length, 2, "a kill must arm a settle bound");
  h.timers[1].fn();

  await assert.rejects(pending, errWith("timeout", "D-7", false));
  assert.deepEqual(f.killed(), ["SIGKILL"]);
});

test("fileCard hard-bounds a child that never closes without an id as orphan possible", async () => {
  const f = fake({ stdoutHangs: true, ignoreKill: true });
  const h = setup(() => f.child);
  const pending = h.adapter.fileCard(CARD);
  await tick();

  h.timers[0].fn();
  h.timers[1].fn();

  await assert.rejects(pending, errWith("timeout", null, true));
});

test("wait hard-bounds a child that never closes and a late exit rejection is handled", async () => {
  const f = fake({
    stdoutHangs: true,
    stderrHangs: true,
    ignoreKill: true,
    rejectExitAfterKill: true,
  });
  const h = setup(() => f.child);
  const pending = h.adapter.wait("D-7");
  await tick();

  h.timers[0].fn();
  assert.equal(h.timers.length, 2, "a kill must arm a settle bound");
  h.timers[1].fn();

  await assert.rejects(pending, errWith("timeout", "D-7", false));
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("fileCard refuses oversize output even when an id prefix is parseable", async () => {
  const f = fake({ stdout: ["D-7\n", "more"] });
  const h = setup(() => f.child, { stdoutCapBytes: 4 });
  await assert.rejects(() => h.adapter.fileCard(CARD), errWith("oversize", "D-7", false));
});

test("fileCard classifies a stderr cap kill explicitly, keeping or disclosing the id", async () => {
  const withId = setup(
    () => fake({ stdout: ["D-7\n"], stderr: ["error output longer than the cap"] }).child,
    { stdoutCapBytes: 4 },
  );
  await assert.rejects(
    () => withId.adapter.fileCard(CARD),
    errWith("oversize", "D-7", false),
  );

  const withoutId = setup(
    () => fake({ stderr: ["error output longer than the cap"] }).child,
    { stdoutCapBytes: 4 },
  );
  await assert.rejects(
    () => withoutId.adapter.fileCard(CARD),
    errWith("oversize", null, true),
  );
});

test("fileCard surfaces a non-zero exit and keeps a known id", async () => {
  const noId = setup(() => fake({ code: 1, stderr: ["decisions: nope\n"] }).child);
  await assert.rejects(() => noId.adapter.fileCard(CARD), errWith("add-failed", null, true));

  const withId = setup(() => fake({ stdout: ["D-7\n"], code: 1 }).child);
  await assert.rejects(() => withId.adapter.fileCard(CARD), errWith("add-failed", "D-7", false));
});

test("fileCard never adopts a pre-existing duplicate id from an error message", async () => {
  const h = setup(
    () => fake({ code: 1, stderr: ["decisions: D-99 already asks this\n"] }).child,
  );
  await assert.rejects(() => h.adapter.fileCard(CARD), errWith("add-failed", null, true));
});

test("fileCard treats a spawn error as no card at all", async () => {
  const h = setup(() => fake({ code: null, signal: "spawn-error" }).child);
  await assert.rejects(() => h.adapter.fileCard(CARD), errWith("spawn-failed", null, false));
});

test("fileCard does not spawn when the signal was already aborted", async () => {
  const h = setup(() => {
    throw new Error("must not spawn");
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => h.adapter.fileCard(CARD, controller.signal),
    errWith("aborted", null, false),
  );
  assert.equal(h.specs.length, 0);
});

// ---------------------------------------------------------------------------
// wait
// ---------------------------------------------------------------------------

test("wait binds the exact canonical id and returns raw stdout plus the exit", async () => {
  const stdout = "  answered: 1 — Run it  \n\n";
  const f = fake({ stdout: [stdout], code: 0 });
  const h = setup(() => f.child);

  assert.deepEqual(await h.adapter.wait("D-7"), {
    cardId: "D-7",
    code: 0,
    signal: null,
    stdout,
  });
  assert.deepEqual(h.specs[0].argv, [BIN, "wait", "D-7", "--timeout", "300"]);
  assert.equal(h.specs[0].shell, false);
  assert.equal(f.stdin(), "");
  assert.equal(f.ended(), true);
  assert.equal(h.timers[0].ms, 305_000);
});

test("wait surfaces a non-zero exit instead of interpreting the option itself", async () => {
  const stdout = "pending: D-7 is still open\n";
  const h = setup(() => fake({ stdout: [stdout], code: 3 }).child);
  assert.deepEqual(await h.adapter.wait("D-7"), {
    cardId: "D-7",
    code: 3,
    signal: null,
    stdout,
  });
});

test("wait surfaces a signal-killed exit without throwing", async () => {
  const h = setup(() => fake({ stdout: ["partial"], code: null, signal: "SIGTERM" }).child);
  assert.deepEqual(await h.adapter.wait("D-7"), {
    cardId: "D-7",
    code: null,
    signal: "SIGTERM",
    stdout: "partial",
  });
});

test("wait refuses every non-canonical id without spawning", async () => {
  for (const id of ["D-07", "D-0", "D-", "d-7", " D-7", "D-7 ", "D-7\n", "", "D-1x"]) {
    const h = setup(() => {
      throw new Error("must not spawn");
    });
    await assert.rejects(
      () => h.adapter.wait(id),
      errCode("bad-id"),
      `expected ${JSON.stringify(id)} to be refused`,
    );
    assert.equal(h.specs.length, 0);
  }
});

test("wait abort, deadline, oversize and spawn errors all carry the id waited on", async () => {
  const aborted = fake({ hanging: true });
  const h1 = setup(() => aborted.child);
  const controller = new AbortController();
  const pending = h1.adapter.wait("D-7", controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(pending, errWith("aborted", "D-7", false));

  const timed = fake({ hanging: true });
  const h2 = setup(() => timed.child);
  const pending2 = h2.adapter.wait("D-7");
  await tick();
  h2.timers[0].fn();
  await assert.rejects(pending2, errWith("timeout", "D-7", false));

  const h3 = setup(() => fake({ stdout: ["too much"] }).child, { stdoutCapBytes: 4 });
  await assert.rejects(() => h3.adapter.wait("D-7"), errWith("oversize", "D-7", false));

  const h4 = setup(() => fake({ code: null, signal: "spawn-error" }).child);
  await assert.rejects(() => h4.adapter.wait("D-7"), errWith("spawn-failed", "D-7", false));
});

test("wait classifies a stderr cap kill as oversize instead of a normal exit", async () => {
  const h = setup(
    () => fake({ code: 0, stderr: ["error output longer than the cap"] }).child,
    { stdoutCapBytes: 4 },
  );
  await assert.rejects(() => h.adapter.wait("D-7"), errWith("oversize", "D-7", false));
});

test("wait does not spawn when the signal was already aborted", async () => {
  const h = setup(() => {
    throw new Error("must not spawn");
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => h.adapter.wait("D-7", controller.signal),
    errWith("aborted", "D-7", false),
  );
  assert.equal(h.specs.length, 0);
});

// ---------------------------------------------------------------------------
// retire
// ---------------------------------------------------------------------------

function retireSetup(results: readonly FakeOptions[]): Harness {
  let index = 0;
  return setup(() => {
    const child = fake(results[index] ?? {});
    index += 1;
    return child.child;
  });
}

test("retire withdraws then closes exactly the supplied id", async () => {
  const h = retireSetup([{ code: 0 }, { code: 0 }]);
  await h.adapter.retire("D-7", "ran");
  assert.deepEqual(
    h.specs.map((spec) => spec.argv),
    [
      [BIN, "withdraw", "D-7", "ran"],
      [BIN, "close", "D-7"],
    ],
  );
  assert.equal(h.specs[0].shell, false);
  assert.equal(h.timers[0].ms, 2_000);
  assert.equal(h.timers[1].ms, 2_000);
});

test("retire closes an answered, withdrawn or seen card after withdraw refuses it", async () => {
  for (const status of ["answered", "withdrawn", "seen"]) {
    const h = retireSetup([
      { code: 1, stderr: [`decisions: D-7 is ${status}, not open\n`] },
      { code: 0 },
    ]);
    await h.adapter.retire("D-7", "ran");
    assert.equal(h.specs.length, 2);
  }
});

test("retire is idempotent when the card is already gone", async () => {
  const missing = retireSetup([
    { code: 1, stderr: ["decisions: D-7 not found in /q\n"] },
  ]);
  await missing.adapter.retire("D-7", "ran");
  assert.equal(missing.specs.length, 1);

  const raced = retireSetup([
    { code: 0 },
    { code: 1, stderr: ["decisions: D-7 not found in /q\n"] },
  ]);
  await raced.adapter.retire("D-7", "ran");
  assert.equal(raced.specs.length, 2);

  const twice = retireSetup([
    { code: 0 },
    { code: 0 },
    { code: 1, stderr: ["decisions: D-7 not found in /q\n"] },
  ]);
  await twice.adapter.retire("D-7", "ran");
  await twice.adapter.retire("D-7", "cancelled");
  assert.equal(twice.specs.length, 3);
});

test("retire never reports success for an unknown withdraw or close outcome", async () => {
  const withdrawFailed = retireSetup([
    { code: 1, stderr: ["decisions: permission denied\n"] },
  ]);
  await assert.rejects(
    () => withdrawFailed.adapter.retire("D-7", "ran"),
    errCode("retire-failed"),
  );
  assert.equal(withdrawFailed.specs.length, 1, "close must not run after an unknown withdraw");

  const closeFailed = retireSetup([
    { code: 0 },
    { code: 1, stderr: ["decisions: D-7 is still open: answer or withdraw it first\n"] },
  ]);
  await assert.rejects(() => closeFailed.adapter.retire("D-7", "ran"), errCode("retire-failed"));
  assert.equal(closeFailed.specs.length, 2);
});

test("retire refuses non-canonical ids before spawning", async () => {
  for (const id of ["D-07", "D-0", "D-", "d-7", "D-7 ", "D-7\n", ""]) {
    const h = setup(() => {
      throw new Error("must not spawn");
    });
    await assert.rejects(() => h.adapter.retire(id, "ran"), errCode("bad-id"));
    assert.equal(h.specs.length, 0);
  }
});

test("retire sanitizes the reason so it cannot become a CLI flag or extra line", async () => {
  const h = retireSetup([{ code: 0 }, { code: 0 }]);
  await h.adapter.retire("D-7", "--close\n--force");
  assert.deepEqual(h.specs[0].argv, [BIN, "withdraw", "D-7", "retired"]);
});

test("retire abort, timeout and spawn error keep the outcome honest", async () => {
  const aborted = fake({ hanging: true });
  const h1 = setup(() => aborted.child);
  const controller = new AbortController();
  const pending = h1.adapter.retire("D-7", "ran", controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(pending, errWith("aborted", "D-7", false));

  const hangingWithdraw = fake({ hanging: true });
  const h2 = setup(() => hangingWithdraw.child);
  const pending2 = h2.adapter.retire("D-7", "ran");
  await tick();
  h2.timers[0].fn();
  await assert.rejects(pending2, errWith("timeout", "D-7", false));

  const spawnError = setup(() => fake({ code: null, signal: "spawn-error" }).child);
  await assert.rejects(() => spawnError.adapter.retire("D-7", "ran"), errWith("spawn-failed", "D-7", false));
});

test("retire fails closed when a capped close is killed before its exit", async () => {
  const withdraw = fake({ code: 0 });
  const close = fake({ stdout: ["this path is longer than the cap"], hanging: true });
  let index = 0;
  const h = setup(() => (index++ === 0 ? withdraw.child : close.child), {
    stdoutCapBytes: 4,
  });
  // The cap kill drives the real exit to code:null/SIGKILL, so a capped close is not evidence.
  await assert.rejects(() => h.adapter.retire("D-7", "ran"), errWith("retire-failed", "D-7", false));
  assert.equal(h.specs.length, 2);
});

test("retire timeout during close carries the id and never claims success", async () => {
  const withdraw = fake({ code: 0 });
  const close = fake({ hanging: true });
  let index = 0;
  const h = setup(() => (index++ === 0 ? withdraw.child : close.child));

  const pending = h.adapter.retire("D-7", "ran");
  await tick();
  assert.equal(h.timers.length, 2);
  h.timers[1].fn();

  await assert.rejects(pending, errWith("timeout", "D-7", false));
});

test("retire fails closed when error output is truncated", async () => {
  const f = fake({
    code: 1,
    stderr: ["decisions: unknown failure that is longer than the cap"],
  });
  const h = setup(() => f.child, { stdoutCapBytes: 4 });
  await assert.rejects(() => h.adapter.retire("D-7", "ran"), errCode("retire-failed"));
  assert.equal(h.specs.length, 1);
});
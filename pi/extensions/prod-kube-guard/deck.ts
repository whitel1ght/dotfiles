// Bounded decisions CLI adapter for D-1712.
//
// Scope: exactly three operations against one fixed, absolute, trusted `decide` binary:
//   fileCard(card) -> `decide add ...` (question/options/source as argv; Markdown on stdin)
//   wait(id)       -> `decide wait <id> --timeout <seconds>`
//   retire(id)     -> `decide withdraw <id> <reason>` then `decide close <id>`
//
// This module is deliberately independent of approval.ts/operations.ts. It does not
// import a gate, a runner, or a model-facing tool. It never uses a shell, never writes
// the decisions store directly, never reads credentials or clusters, and never touches
// the network. The caller must supply an absolute path from trusted extension config and
// may pass a trusted env map; nothing here may be populated from model input.
//
// Contract notes, pinned to the decisions CLI source (src/cli.rs, src/store.rs):
//   - `add` prints exactly `D-<n>` + one LF. Parsing is strict: no leading zeros, no
//     surrounding whitespace, no CRLF, no extra lines. A malformed/oversize id is not
//     treated as a card we can clean up safely.
//   - `wait` prints one `Outcome::describe` line and exits 0/3/4/5 (or 1). The adapter
//     returns stdout byte-for-byte (decoded UTF-8, never trimmed) plus the exit code. It
//     does NOT decide whether option 1 was selected; that is the pure gate's job.
//   - `withdraw` only accepts an open card; `close` only accepts answered/withdrawn/seen.
//     Retire is idempotent for the two expected "already gone" cases and otherwise fails
//     closed. It never reports success for a command whose outcome is unknown.
//
// Boundedness and orphan disclosure:
//   - Every child has its own hard deadline and is killed on abort/deadline/output-cap.
//     A kill arms a short settle bound, so a child that never closes still cannot keep
//     a call pending forever; partially captured stdout is kept for late-id cleanup.
//   - `add` gets a short deadline. If it is killed after printing a canonical id, the
//     error carries `cardId` so the caller can retire that late card. If the outcome is
//     unknown (killed before an id, or a success with an unusable id), the error carries
//     `orphanPossible: true`; that is rare but unavoidable because `decide add` is not
//     transactional from here.
//   - `wait` and `retire` always know their id, so their errors carry it.

import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

const CARD_ID_PATTERN = /^D-[1-9][0-9]*$/;
const RETIRE_REASON_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const NOT_FOUND_PATTERN = / not found in /;
const NOT_OPEN_PATTERN = / is (?:answered|withdrawn|seen), not open/;

export const DEFAULT_FILE_DEADLINE_MS = 5_000;
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 300;
export const DEFAULT_RETIRE_DEADLINE_MS = 2_000;
export const DEFAULT_STDOUT_CAP_BYTES = 4 * 1024;
const MAX_CARD_CONTEXT_CHARS = 64 * 1024;
/** After a kill, wait at most this long for the child to close before settling. */
const KILL_SETTLE_MS = 250;

export type DeckCard = {
  readonly question: string;
  readonly options: readonly string[];
  /** Markdown context, sent on stdin. */
  readonly context: string;
  readonly source: string;
};

export type DeckCardRef = { readonly id: string };

export type DeckWaitResult = {
  /** Always the canonical id this adapter waited on, never an id parsed from stdout. */
  readonly cardId: string;
  readonly code: number | null;
  readonly signal: string | null;
  /** Raw UTF-8 stdout as returned by `decide wait`; never trimmed or interpreted. */
  readonly stdout: string;
};

export type DeckErrorCode =
  | "bad-config"
  | "bad-card"
  | "bad-id"
  | "spawn-failed"
  | "add-failed"
  | "wait-failed"
  | "retire-failed"
  | "timeout"
  | "aborted"
  | "oversize";

export type DeckErrorOptions = {
  readonly cardId?: string | null;
  readonly orphanPossible?: boolean;
};

export class DeckError extends Error {
  readonly code: DeckErrorCode;
  /** Known filed card id, when the adapter learned one before failing. */
  readonly cardId: string | null;
  /** True only when a child may have filed a card whose id is unknown. */
  readonly orphanPossible: boolean;

  constructor(code: DeckErrorCode, message: string, options: DeckErrorOptions = {}) {
    super(message);
    this.name = "DeckError";
    this.code = code;
    this.cardId = options.cardId ?? null;
    this.orphanPossible = options.orphanPossible ?? false;
  }
}

export type DeckSpawnSpec = {
  readonly argv: readonly string[];
  readonly shell: false;
  readonly stdin: "pipe";
  readonly stdout: "pipe";
  readonly stderr: "pipe";
  /** Trusted environment entries merged over the parent environment. */
  readonly env?: Readonly<Record<string, string>>;
};

export type DeckExit = {
  readonly code: number | null;
  readonly signal: string | null;
};

/** Minimal child shape. Tests inject fakes; production uses `nodeSpawn`. */
export type DeckChild = {
  readonly stdout: AsyncIterable<Uint8Array> | null;
  readonly stderr: AsyncIterable<Uint8Array> | null;
  readonly exited: Promise<DeckExit>;
  write(chunk: string): void;
  end(): void;
  kill(signal?: string): void;
};

export type DeckSpawn = (spec: DeckSpawnSpec) => DeckChild;

export type DecideAdapterConfig = {
  /** Absolute, trusted path to the decisions binary. Never model input. */
  readonly decideBin: string;
  /** Hard deadline for `decide add`. Default 5 s. */
  readonly fileDeadlineMs?: number;
  /** Passed as `decide wait --timeout <seconds>`. Default 300. */
  readonly waitTimeoutSeconds?: number;
  /** Hard deadline for the `wait` child; must exceed the CLI timeout. */
  readonly waitDeadlineMs?: number;
  /** Hard deadline for each retire command. Default 2 s. */
  readonly retireDeadlineMs?: number;
  /** Per-stream capture cap. Default 4 KiB. */
  readonly stdoutCapBytes?: number;
  /** Trusted environment entries to pass to every child; never model input. */
  readonly env?: Readonly<Record<string, string>>;
  /** Test seam; defaults to `nodeSpawn`. */
  readonly spawn?: DeckSpawn;
  /** Test seam for deadlines; defaults to `setTimeout`. */
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
};

export type DecideAdapter = {
  fileCard(card: DeckCard, signal?: AbortSignal): Promise<DeckCardRef>;
  wait(cardId: string, signal?: AbortSignal): Promise<DeckWaitResult>;
  /** Resolves only when the card is known retired or already gone; throws otherwise. */
  retire(cardId: string, reason: string, signal?: AbortSignal): Promise<void>;
};

export function createDecideAdapter(config: DecideAdapterConfig): DecideAdapter {
  if (config === null || typeof config !== "object") {
    throw new DeckError("bad-config", "adapter config is required");
  }
  const decideBin = trustedBinary(config.decideBin);
  const fileDeadlineMs = boundedMs(
    "fileDeadlineMs",
    config.fileDeadlineMs ?? DEFAULT_FILE_DEADLINE_MS,
    1,
    60_000,
  );
  const waitTimeoutSeconds = boundedInt(
    "waitTimeoutSeconds",
    config.waitTimeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS,
    1,
    3_600,
  );
  const waitDeadlineMs = boundedMs(
    "waitDeadlineMs",
    config.waitDeadlineMs ?? (waitTimeoutSeconds + 5) * 1_000,
    waitTimeoutSeconds * 1_000 + 1,
    3_700_000,
  );
  const retireDeadlineMs = boundedMs(
    "retireDeadlineMs",
    config.retireDeadlineMs ?? DEFAULT_RETIRE_DEADLINE_MS,
    1,
    30_000,
  );
  const stdoutCapBytes = boundedInt(
    "stdoutCapBytes",
    config.stdoutCapBytes ?? DEFAULT_STDOUT_CAP_BYTES,
    1,
    64 * 1024,
  );
  const spawnFn = config.spawn ?? nodeSpawn;
  const setTimer = config.setTimer ?? defaultSetTimer;
  const env = trustedEnv(config.env);
  if (typeof spawnFn !== "function" || typeof setTimer !== "function") {
    throw new DeckError("bad-config", "spawn and setTimer must be functions");
  }

  async function fileCard(card: DeckCard, signal?: AbortSignal): Promise<DeckCardRef> {
    const valid = validateCard(card);
    const result = await runProcess({
      argv: addArgv(decideBin, valid),
      stdin: valid.context,
      deadlineMs: fileDeadlineMs,
      signal,
      capBytes: stdoutCapBytes,
      env,
      spawnFn,
      setTimer,
    });
    const parsedId = parseAddedId(result.stdout);
    const orphanPossible = result.spawned && parsedId === null;

    if (result.spawnError) {
      throw new DeckError("spawn-failed", "decide add did not start", {
        cardId: null,
        orphanPossible: false,
      });
    }
    if (result.aborted) {
      throw new DeckError(
        "aborted",
        parsedId === null
          ? "decide add was aborted; a card may have been filed with an unknown id (orphan possible)"
          : "decide add was aborted after printing its id; retire that card",
        { cardId: parsedId, orphanPossible },
      );
    }
    if (result.timedOut) {
      throw new DeckError(
        "timeout",
        parsedId === null
          ? "decide add exceeded its deadline; a card may have been filed with an unknown id (orphan possible)"
          : "decide add exceeded its deadline after printing its id; retire that card",
        { cardId: parsedId, orphanPossible },
      );
    }
    if (result.stdoutTruncated) {
      throw new DeckError(
        "oversize",
        "decide add output exceeded the cap; the card id is not trustworthy (orphan possible)",
        { cardId: parsedId, orphanPossible: result.spawned && parsedId === null },
      );
    }
    if (result.stderrTruncated) {
      throw new DeckError(
        "oversize",
        "decide add error output exceeded the cap; the outcome is not trustworthy (orphan possible without an id)",
        { cardId: parsedId, orphanPossible: result.spawned && parsedId === null },
      );
    }
    if (result.stdinFailed) {
      throw new DeckError(
        "add-failed",
        "decide add did not receive its context; it may have filed an incomplete card",
        { cardId: parsedId, orphanPossible },
      );
    }
    if (result.code !== 0) {
      throw new DeckError("add-failed", "decide add failed", {
        cardId: parsedId,
        orphanPossible,
      });
    }
    if (parsedId === null) {
      throw new DeckError(
        "bad-id",
        "decide add succeeded but did not print a canonical D-<n> id (orphan possible)",
        { cardId: null, orphanPossible: result.spawned },
      );
    }
    return { id: parsedId };
  }

  async function wait(cardId: string, signal?: AbortSignal): Promise<DeckWaitResult> {
    const id = canonicalId(cardId);
    const result = await runProcess({
      argv: waitArgv(decideBin, id, waitTimeoutSeconds),
      stdin: undefined,
      deadlineMs: waitDeadlineMs,
      signal,
      capBytes: stdoutCapBytes,
      env,
      spawnFn,
      setTimer,
    });

    if (result.spawnError) {
      throw new DeckError("spawn-failed", "decide wait did not start", { cardId: id });
    }
    if (result.aborted) {
      throw new DeckError("aborted", "decide wait was aborted", { cardId: id });
    }
    if (result.timedOut) {
      throw new DeckError("timeout", "decide wait exceeded its deadline", { cardId: id });
    }
    if (result.stdoutTruncated) {
      throw new DeckError("oversize", "decide wait output exceeded the cap", { cardId: id });
    }
    if (result.stderrTruncated) {
      throw new DeckError("oversize", "decide wait error output exceeded the cap", {
        cardId: id,
      });
    }
    if (result.stdinFailed) {
      throw new DeckError("wait-failed", "decide wait could not close stdin", { cardId: id });
    }
    return { cardId: id, code: result.code, signal: result.signal, stdout: result.stdout };
  }

  async function retire(
    cardId: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const id = canonicalId(cardId);
    const safeReason = retireReason(reason);

    const withdrawn = await runProcess({
      argv: withdrawArgv(decideBin, id, safeReason),
      stdin: undefined,
      deadlineMs: retireDeadlineMs,
      signal,
      capBytes: stdoutCapBytes,
      env,
      spawnFn,
      setTimer,
    });
    assertRetireStep("decide withdraw", id, withdrawn);
    if (withdrawn.code === 0) {
      // Withdrawn: continue to close it out of the deck.
    } else if (withdrawn.stderrTruncated) {
      throw new DeckError("retire-failed", "decide withdraw error output was not trustworthy", {
        cardId: id,
      });
    } else if (NOT_FOUND_PATTERN.test(withdrawn.stderr)) {
      return;
    } else if (!NOT_OPEN_PATTERN.test(withdrawn.stderr)) {
      throw new DeckError("retire-failed", "decide withdraw failed; the card may still be open", {
        cardId: id,
      });
    }

    const closed = await runProcess({
      argv: closeArgv(decideBin, id),
      stdin: undefined,
      deadlineMs: retireDeadlineMs,
      signal,
      capBytes: stdoutCapBytes,
      env,
      spawnFn,
      setTimer,
    });
    assertRetireStep("decide close", id, closed);
    if (closed.code === 0) return;
    if (closed.stderrTruncated) {
      throw new DeckError("retire-failed", "decide close error output was not trustworthy", {
        cardId: id,
      });
    }
    if (NOT_FOUND_PATTERN.test(closed.stderr)) {
      return;
    }
    throw new DeckError("retire-failed", "decide close failed; the card may still be open", {
      cardId: id,
    });
  }

  return Object.freeze({ fileCard, wait, retire });
}

/** Thin real spawn wrapper. `shell:false`; no cwd override; env only from the trusted spec. */
export function nodeSpawn(spec: DeckSpawnSpec): DeckChild {
  const program = spec.argv[0];
  if (!program || !isAbsolute(program)) {
    throw new DeckError("bad-config", "argv[0] must be an absolute program path");
  }
  const child = spawn(program, spec.argv.slice(1), {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    ...(spec.env ? { env: { ...process.env, ...spec.env } } : {}),
  });
  const exited = new Promise<DeckExit>((resolve) => {
    let settled = false;
    const settle = (exit: DeckExit) => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
    child.once("error", () => settle({ code: null, signal: "spawn-error" }));
    child.once("close", (code, signal) => settle({ code, signal }));
  });
  child.stdin?.on("error", () => {
    // A child that exits before reading stdin must not become an unhandled error.
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    write: (chunk) => {
      child.stdin?.write(chunk);
    },
    end: () => {
      child.stdin?.end();
    },
    kill: (signal) => {
      try {
        child.kill((signal ?? "SIGKILL") as NodeJS.Signals);
      } catch {
        // Already reaped.
      }
    },
  };
}

type ProcessRequest = {
  readonly argv: readonly string[];
  readonly stdin: string | undefined;
  readonly deadlineMs: number;
  readonly signal: AbortSignal | undefined;
  readonly capBytes: number;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly spawnFn: DeckSpawn;
  readonly setTimer: (ms: number, fn: () => void) => () => void;
};

type ProcessResult = {
  readonly spawned: boolean;
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly spawnError: boolean;
  readonly stdinFailed: boolean;
};

const EMPTY_RESULT: ProcessResult = {
  spawned: false,
  code: null,
  signal: null,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  timedOut: false,
  aborted: false,
  spawnError: false,
  stdinFailed: false,
};

async function runProcess(req: ProcessRequest): Promise<ProcessResult> {
  if (req.signal?.aborted) return { ...EMPTY_RESULT, aborted: true };

  let child: DeckChild;
  try {
    child = req.spawnFn({
      argv: req.argv,
      shell: false,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      ...(req.env ? { env: req.env } : {}),
    });
  } catch {
    return { ...EMPTY_RESULT, spawnError: true };
  }

  let settleResolve!: () => void;
  const settled = new Promise<void>((resolve) => {
    settleResolve = resolve;
  });
  let cancelSettle: (() => void) | undefined;

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    try {
      cancelSettle = req.setTimer(KILL_SETTLE_MS, () => settleResolve());
    } catch {
      settleResolve();
    }
  };

  let timedOut = false;
  let aborted = false;
  const onAbort = () => {
    if (timedOut || aborted) return;
    aborted = true;
    kill();
  };

  let cancelTimer: (() => void) | undefined;
  try {
    cancelTimer = req.setTimer(req.deadlineMs, () => {
      if (timedOut || aborted) return;
      timedOut = true;
      kill();
    });
  } catch {
    timedOut = true;
    kill();
  }

  if (req.signal) {
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
  }

  const stdoutCapture = captureCapped(child.stdout, req.capBytes, kill);
  const stderrCapture = captureCapped(child.stderr, req.capBytes, kill);

  let stdinFailed = false;
  try {
    if (req.stdin !== undefined) child.write(req.stdin);
  } catch {
    stdinFailed = true;
    kill();
  }
  try {
    child.end();
  } catch {
    stdinFailed = true;
    kill();
  }

  let exit: DeckExit;
  try {
    exit = await Promise.race([
      child.exited.catch((): DeckExit => ({ code: null, signal: null })),
      settled.then((): DeckExit => ({ code: null, signal: null })),
    ]);
  } catch {
    exit = { code: null, signal: null };
  }

  let stdout: Capped;
  let stderr: Capped;
  try {
    const captured = await Promise.race([
      Promise.all([stdoutCapture.done, stderrCapture.done]).then(([a, b]) => ({ a, b })),
      settled.then(() => null),
    ]);
    if (captured) {
      stdout = captured.a;
      stderr = captured.b;
    } else {
      stdout = stdoutCapture.current();
      stderr = stderrCapture.current();
    }
  } catch {
    stdout = stdoutCapture.current();
    stderr = stderrCapture.current();
  } finally {
    try {
      cancelTimer?.();
    } catch {
      // Timer cleanup is best effort.
    }
    try {
      cancelSettle?.();
    } catch {
      // Settle timer cleanup is best effort.
    }
    req.signal?.removeEventListener("abort", onAbort);
  }

  return {
    spawned: true,
    code: exit.code,
    signal: exit.signal,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    timedOut,
    aborted,
    spawnError: exit.signal === "spawn-error",
    stdinFailed,
  };
}

type Capped = { readonly text: string; readonly truncated: boolean };

type CappedCapture = {
  readonly done: Promise<Capped>;
  current(): Capped;
};

function captureCapped(
  stream: AsyncIterable<Uint8Array> | null,
  cap: number,
  onLimit: () => void,
): CappedCapture {
  if (!stream) {
    const empty: Capped = { text: "", truncated: false };
    return { done: Promise.resolve(empty), current: () => empty };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  const current = (): Capped => ({
    text: new TextDecoder("utf-8", { fatal: false }).decode(concat(chunks)),
    truncated,
  });
  const done = (async () => {
    try {
      for await (const chunk of stream) {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        if (size + bytes.byteLength > cap) {
          const remaining = cap - size;
          if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
          truncated = true;
          onLimit();
          break;
        }
        chunks.push(bytes);
        size += bytes.byteLength;
      }
    } catch {
      truncated = true;
    }
    return current();
  })();
  return { done, current };
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function assertRetireStep(
  label: string,
  cardId: string,
  result: ProcessResult,
): void {
  if (result.spawnError) {
    throw new DeckError("spawn-failed", `${label} did not start`, { cardId });
  }
  if (result.aborted) {
    throw new DeckError("aborted", `${label} was aborted; the card may still be open`, {
      cardId,
    });
  }
  if (result.timedOut) {
    throw new DeckError("timeout", `${label} exceeded its deadline; the card may still be open`, {
      cardId,
    });
  }
  if (result.stdinFailed) {
    throw new DeckError("retire-failed", `${label} could not close stdin`, { cardId });
  }
}

function addArgv(bin: string, card: DeckCard): readonly string[] {
  return Object.freeze([
    bin,
    "add",
    `--question=${card.question}`,
    ...card.options.map((option) => `--option=${option}`),
    `--source=${card.source}`,
  ]);
}

function waitArgv(bin: string, id: string, timeoutSeconds: number): readonly string[] {
  return Object.freeze([bin, "wait", id, "--timeout", String(timeoutSeconds)]);
}

function withdrawArgv(bin: string, id: string, reason: string): readonly string[] {
  return Object.freeze([bin, "withdraw", id, reason]);
}

function closeArgv(bin: string, id: string): readonly string[] {
  return Object.freeze([bin, "close", id]);
}

function trustedBinary(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !isAbsolute(value) ||
    /[\0\n\r]/.test(value)
  ) {
    throw new DeckError(
      "bad-config",
      "decideBin must be an absolute trusted path with no control characters",
    );
  }
  return value;
}

function trustedEnv(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new DeckError("bad-config", "env must be a plain object of trusted string values");
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (
      key.length === 0 ||
      key.includes("=") ||
      /[\0\n\r]/.test(key) ||
      typeof entry !== "string" ||
      entry.includes("\0")
    ) {
      throw new DeckError(
        "bad-config",
        "env keys must not contain '=' or control characters; values must be strings without NUL",
      );
    }
    out[key] = entry;
  }
  return Object.freeze(out);
}

function boundedMs(label: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new DeckError("bad-config", `${label} must be a finite number in [${min}, ${max}] ms`);
  }
  return value;
}

function boundedInt(label: string, value: unknown, min: number, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new DeckError("bad-config", `${label} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function validateCard(card: DeckCard): DeckCard {
  if (card === null || typeof card !== "object" || Array.isArray(card)) {
    throw new DeckError("bad-card", "card must be an object");
  }
  requireArg("question", card.question, 1, 500);
  requireArg("source", card.source, 0, 200);
  if (!Array.isArray(card.options) || card.options.length < 2 || card.options.length > 9) {
    throw new DeckError("bad-card", "card must have 2 to 9 options");
  }
  for (const option of card.options) requireArg("option", option, 1, 500);
  if (
    typeof card.context !== "string" ||
    card.context.includes("\0") ||
    card.context.length > MAX_CARD_CONTEXT_CHARS
  ) {
    throw new DeckError("bad-card", "card context must be bounded text without NUL");
  }
  return card;
}

function requireArg(label: string, value: unknown, min: number, max: number): void {
  if (
    typeof value !== "string" ||
    value.length < min ||
    value.length > max ||
    /[\0\r\n]/.test(value)
  ) {
    throw new DeckError("bad-card", `${label} must be bounded single-line text`);
  }
}

function canonicalId(value: unknown): string {
  if (typeof value !== "string" || !CARD_ID_PATTERN.test(value)) {
    throw new DeckError(
      "bad-id",
      "card id must be canonical D-<n> without leading zeros or whitespace",
    );
  }
  return value;
}

/** Accept `D-<n>` with at most one final LF and nothing else. */
function parseAddedId(stdout: string): string | null {
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  return CARD_ID_PATTERN.test(line) ? line : null;
}

function retireReason(reason: unknown): string {
  return typeof reason === "string" && RETIRE_REASON_PATTERN.test(reason) ? reason : "retired";
}

function defaultSetTimer(ms: number, fn: () => void): () => void {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
}
// Inert single-call approval gate for D-1712.
//
// Scope: freeze one argv snapshot, file one deck card for it, wait for the deck's
// *explicit option 1* answer, and hand the frozen argv to an injected runner exactly
// once. Nothing here touches the filesystem, a CLI, a shell, a subprocess, a model
// tool, or a credential.
//
// The deck answer proves only "the selected explicit option on this card". It is NOT
// proof that an authenticated human answered: the decisions store records no author,
// and the deck/`decide answer` are the same write. Treat this as a local control
// against an over-eager caller, not as an authentication boundary or a sandbox.
// The card says this to the approver too.
//
// The only accepted approval signal is the documented one-line `decide wait` result:
//   exit 0 AND stdout exactly `answered: 1 — <frozen option-1 text>` (+ one final LF).
// Own-words answers, notes, option 2, extra lines, and any other text are refusals.
//
// Adapter obligations (not enforceable here; keep the adapters inert until tested):
//   fileCard(card, signal): <= 5 s, honor/withdraw on abort, return `D-<n>` (no leading
//     zeros), never reuse an id, and return the id even if later bookkeeping fails.
//     `decide add` is not known to be atomic here; if it files then throws, the gate
//     has no id and cannot retire that card.
//   wait(cardId, signal): bound by the gate's lease timer, but also use the CLI timeout
//     (`ttl + grace`), bind to `decide wait <id>`, return the same cardId, exit on abort,
//     bounded stdout, exact UTF-8, and never throw synchronously.
//   retire(cardId, reason): <= 2 s, idempotent, safe on missing/closed ids. The gate
//     reports `retire-failed` instead of swallowing it; it does not retry forever.
//   run(argv, signal): independent hard timeout, shell:false, no stdin, absolute
//     allowlisted executable, fixed cwd, minimal env, re-check the allowlist immediately
//     before spawn, SIGTERM then SIGKILL on abort, at-most-once, structured result.
//   clock/timer: monotonic `now`; the gate caps the lease so `setTimeout` cannot overflow.
// The caller must create one gate per process. One request may be in flight across the
// whole process, and duplicate-card detection is shared in this module, but neither is
// persisted across restarts.

export type Card = {
  readonly question: string;
  readonly options: readonly [string, string];
  /** Lossless JSON argv vector plus the non-authentication/non-sandbox disclaimer. */
  readonly context: string;
  readonly source: string;
};

export type CardRef = { readonly id: string };

/**
 * The stable `decide wait` contract. `cardId` is required so an adapter cannot replay
 * a stale exact line for another card.
 */
export type WaitResult = {
  readonly cardId: string;
  readonly code: number | null;
  readonly stdout: string;
};

export type Deps = {
  /** Injected clock in milliseconds. */
  now(): number;
  /** File the card and return its stable `D-<n>` id. Must honor `signal`. */
  fileCard(card: Card, signal: AbortSignal): Promise<CardRef>;
  /** `decide wait <id> --timeout S`; must stop when `signal` aborts. */
  wait(cardId: string, signal: AbortSignal): Promise<WaitResult>;
  /** Retire/withdraw/close the card. At most once per request for the id it filed. */
  retire(cardId: string, reason: string): Promise<void>;
  /** Execute the frozen argv once, with `shell:false`-equivalent semantics. */
  run(argv: readonly string[], signal: AbortSignal): Promise<unknown>;
  /** Optional timer injection for deterministic tests; defaults to `setTimeout`. */
  setTimer?(ms: number, fn: () => void): () => void;
  /** Observability for failed retires, including late ids learned after cancellation. */
  onRetireFailure?(cardId: string, reason: string): void;
};

/** Unknown keys are rejected, not silently ignored. */
export type RequestInput = {
  readonly argv: readonly string[];
  readonly ttlMs: number;
  readonly note?: string;
  readonly question?: string;
  readonly approveText?: string;
  readonly declineText?: string;
  /** Show the UTF-8 script encoded in this argv element verbatim, and retire before launch. */
  readonly verbatimScriptIndex?: number;
};

export type RequestOptions = {
  readonly signal?: AbortSignal;
};

export type FrozenRequest = {
  readonly requestId: number;
  readonly argv: readonly string[];
  readonly card: Card;
  readonly ttlMs: number;
  readonly stagedAt: number;
  readonly expiresAt: number;
  readonly retireBeforeRun: boolean;
};

export type RefusalReason =
  | "nonzero-exit"
  | "not-option-1"
  | "wrong-card"
  | "expired"
  | "duplicate-card";

export type CancelReason =
  | "cancelled"
  | "switched"
  | "aborted"
  | "expired"
  | "wait-failed";

export type RetireStatus = "not-needed" | "retired" | "retire-failed";

type OutcomeBase = {
  readonly cardId: string | null;
  /** True only if the injected runner was invoked. A cancel during run still sets it. */
  readonly launched: boolean;
  readonly retire: RetireStatus;
};

export type ApprovalOutcome =
  | (OutcomeBase & {
      readonly kind: "ran";
      readonly cardId: string;
      readonly argv: readonly string[];
      readonly result: unknown;
    })
  | (OutcomeBase & {
      readonly kind: "refused";
      readonly cardId: string;
      readonly reason: RefusalReason;
    })
  | (OutcomeBase & { readonly kind: "cancelled"; readonly reason: CancelReason })
  | (OutcomeBase & {
      readonly kind: "error";
      readonly reason: "card-failed" | "run-failed";
    });

export const APPROVE_OPTION_TEXT = "The agent runs the exact command once";
export const DECLINE_OPTION_TEXT = "The agent does not run it";
/** The exact documented option-1 line the deck returns. */
export const APPROVAL_LINE = `answered: 1 — ${APPROVE_OPTION_TEXT}`;
export const CARD_SOURCE = "prod-kube-guard";
/** A fixed short lease, counted from staging, so the timer can never overflow. */
export const MAX_TTL_MS = 5 * 60_000;

export type ApprovalErrorCode =
  | "busy"
  | "unsupported-input"
  | "bad-argv"
  | "bad-ttl"
  | "bad-note"
  | "bad-question"
  | "bad-option"
  | "bad-script"
  | "bad-clock"
  | "aborted";

export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode;

  constructor(code: ApprovalErrorCode, message: string = code) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
  }
}

type Active = {
  readonly req: FrozenRequest;
  readonly controller: AbortController;
  /** The gate that owns this request, so another gate's cancel() is a no-op. */
  readonly owner: object;
  launched: boolean;
  abort: (reason: CancelReason) => void;
};

export type ApprovalGate = {
  /**
   * Freeze, file, wait, validate and (only on exact explicit option 1) run.
   * Only one request may be in flight process-wide. Misuse throws `ApprovalError`.
   */
  request(input: RequestInput, options?: RequestOptions): Promise<ApprovalOutcome>;
  /** Abort this gate's active request. The `request` promise settles promptly. */
  cancel(reason?: "cancelled" | "switched"): void;
  /** The live frozen snapshot, or null once it has been consumed for running. */
  current(): FrozenRequest | null;
};

// Shared per process so two gate instances cannot run the same deck id or overlap.
const usedCardIds = new Set<string>();
let active: Active | null = null;
let nextRequestId = 1;

export function createApprovalGate(deps: Deps): ApprovalGate {
  const owner: object = {};

  async function request(
    input: RequestInput,
    options: RequestOptions = {},
  ): Promise<ApprovalOutcome> {
    if (active) throw new ApprovalError("busy", "an approval request is already active");

    const stagedAt = readClock(deps);
    const requestId = nextRequestId;
    const req = freezeRequest(input, stagedAt, requestId);
    nextRequestId += 1;

    const controller = new AbortController();
    const entry: Active = {
      req,
      controller,
      owner,
      launched: false,
      abort: () => {},
    };
    active = entry;
    try {
      return await execute(deps, entry, options.signal);
    } finally {
      if (active === entry) active = null;
    }
  }

  function cancel(reason: "cancelled" | "switched" = "cancelled"): void {
    if (active?.owner === owner) active.abort(reason);
  }

  function current(): FrozenRequest | null {
    return active?.owner === owner && !active.launched ? active.req : null;
  }

  return { request, cancel, current };
}

/**
 * Pure, inert preview. `request` re-freezes at its own staging time, so this preview's
 * expiry is not an approval lease. Useful for a fake-based test or a dry display.
 */
export function freezeRequest(
  input: RequestInput,
  stagedAt: number,
  requestId: number,
): FrozenRequest {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ApprovalError("unsupported-input", "request requires { argv, ttlMs }");
  }
  for (const key of Object.keys(input)) {
    if (key !== "argv" && key !== "ttlMs" && key !== "note" && key !== "question" &&
        key !== "approveText" && key !== "declineText" && key !== "verbatimScriptIndex") {
      throw new ApprovalError(
        "unsupported-input",
        `${key} is not accepted; pass argv, ttlMs and supported card options only`,
      );
    }
  }
  if (typeof stagedAt !== "number" || !Number.isFinite(stagedAt)) {
    throw new ApprovalError("bad-clock", "stagedAt must be a finite number");
  }

  const argv = freezeArgv((input as RequestInput).argv);
  const ttlMs = (input as RequestInput).ttlMs;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new ApprovalError("bad-ttl", "ttlMs must be a positive finite number");
  }
  if (ttlMs > MAX_TTL_MS) {
    throw new ApprovalError("bad-ttl", `ttlMs must not exceed ${MAX_TTL_MS} ms`);
  }

  const note = (input as RequestInput).note;
  if (note !== undefined && (typeof note !== "string" || note.length > 256 || !/^[\x20-\x7e]*$/.test(note))) {
    throw new ApprovalError("bad-note", "note must be printable ASCII and at most 256 characters");
  }
  const question = (input as RequestInput).question;
  if (question !== undefined && (typeof question !== "string" || question.length === 0 || question.length > 200 || !/^[\x20-\x7e]*$/.test(question))) {
    throw new ApprovalError("bad-question", "question must be printable ASCII and 1 to 200 characters");
  }
  const optionText = (value: unknown, fallback: string, field: string): string => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || value.length === 0 || value.length > 120 || !/^[\x20-\x7e]*$/.test(value)) {
      throw new ApprovalError("bad-option", `${field} must be printable ASCII and 1 to 120 characters`);
    }
    return value;
  };
  const approveText = optionText((input as RequestInput).approveText, APPROVE_OPTION_TEXT, "approveText");
  const declineText = optionText((input as RequestInput).declineText, DECLINE_OPTION_TEXT, "declineText");
  const index = input.verbatimScriptIndex;
  let script: string | undefined;
  if (index !== undefined) {
    if (!Number.isInteger(index) || index < 0 || index >= argv.length) {
      throw new ApprovalError("bad-script", "invalid script element index");
    }
    script = decodeReviewScript(argv[index]);
  }
  const expiresAt = stagedAt + ttlMs;
  const card = buildCard(requestId, expiresAt, argv, note, question, index, script, approveText, declineText);
  return Object.freeze({ requestId, argv, card, ttlMs, stagedAt, expiresAt, retireBeforeRun: script !== undefined });
}

async function execute(
  deps: Deps,
  entry: Active,
  external: AbortSignal | undefined,
): Promise<ApprovalOutcome> {
  const { req, controller } = entry;
  let cancelReason: CancelReason | undefined;
  let cardId: string | null = null;
  let launched = false;
  let retirePromise: Promise<RetireStatus> | null = null;
  let retireStatus: RetireStatus = "not-needed";

  const abort = (reason: CancelReason) => {
    cancelReason ??= reason;
    controller.abort(reason);
  };
  entry.abort = abort;

  const onExternalAbort = () => abort("aborted");
  try {
    if (external) {
      if (external.aborted) onExternalAbort();
      else external.addEventListener("abort", onExternalAbort, { once: true });
    }
  } catch {
    // An unusable signal fails closed before any card is filed.
    onExternalAbort();
  }

  function retireOnce(id: string, reason: string): Promise<RetireStatus> {
    if (retirePromise) return retirePromise;
    retirePromise = (async () => {
      try {
        await deps.retire(id, reason);
        retireStatus = "retired";
      } catch {
        retireStatus = "retire-failed";
        try {
          deps.onRetireFailure?.(id, reason);
        } catch {
          // Reporting a retire failure must not become another failure path.
        }
      }
      return retireStatus;
    })();
    return retirePromise;
  }

  function expired(): boolean {
    try {
      const now = deps.now();
      return typeof now !== "number" || !Number.isFinite(now) || now >= req.expiresAt;
    } catch {
      // An unreadable clock fails closed.
      return true;
    }
  }

  const cancelled = (reason: CancelReason): ApprovalOutcome => ({
    kind: "cancelled",
    cardId,
    reason,
    launched,
    retire: retireStatus,
  });

  try {
    if (cancelReason) return cancelled(cancelReason);
    // Do not file a card whose lease already elapsed before `fileCard` was called.
    if (expired()) return cancelled("expired");

    // File the card. If abort wins, keep watching for a late id so it is retired once.
    const filePromise = Promise.resolve().then(() =>
      deps.fileCard(req.card, controller.signal),
    );
    filePromise.then(
      (ref) => {
        const lateId = idOf(ref);
        if (!lateId || !cancelReason) return;
        if (isCardId(lateId)) usedCardIds.add(lateId);
        void retireOnce(lateId, cancelReason);
      },
      (error) => {
        const lateId = cardIdFromError(error);
        if (!lateId || !cancelReason) return;
        usedCardIds.add(lateId);
        void retireOnce(lateId, cancelReason);
      },
    );

    let ref: CardRef;
    try {
      ref = await raceAbort(filePromise, controller.signal);
    } catch (error) {
      // decide add may fail after printing its id, including after an abort.
      // A known id must be retired; an unknown one is disclosed by the caller.
      const failedId = cardIdFromError(error);
      if (failedId) {
        cardId = failedId;
        usedCardIds.add(failedId);
        await retireOnce(failedId, cancelReason ?? "card-failed");
      }
      if (cancelReason) return cancelled(cancelReason);
      return {
        kind: "error",
        cardId,
        reason: "card-failed",
        launched: false,
        retire: retireStatus,
      };
    }

    const rawId = idOf(ref);
    if (!rawId) {
      return {
        kind: "error",
        cardId: null,
        reason: "card-failed",
        launched: false,
        retire: retireStatus,
      };
    }
    if (!isCardId(rawId)) {
      // `decide add` is not known to be atomic; try to close anything it returned.
      await retireOnce(rawId, "invalid-id");
      return {
        kind: "error",
        cardId: null,
        reason: "card-failed",
        launched: false,
        retire: retireStatus,
      };
    }

    cardId = rawId;
    if (cancelReason) {
      await retireOnce(cardId, cancelReason);
      return cancelled(cancelReason);
    }
    if (usedCardIds.has(cardId)) {
      await retireOnce(cardId, "duplicate-card");
      return {
        kind: "refused",
        cardId,
        reason: "duplicate-card",
        launched: false,
        retire: retireStatus,
      };
    }
    usedCardIds.add(cardId);

    if (expired()) {
      await retireOnce(cardId, "expired");
      return {
        kind: "refused",
        cardId,
        reason: "expired",
        launched: false,
        retire: retireStatus,
      };
    }

    // Bound the wait with the lease counted from staging, not from filing.
    const waitPromise = Promise.resolve().then(() => deps.wait(cardId!, controller.signal));
    waitPromise.catch(() => {});
    let cancelTimer: (() => void) | undefined;
    try {
      let delay = 0;
      try {
        delay = Math.max(0, req.expiresAt - deps.now());
      } catch {
        delay = 0;
      }
      cancelTimer = (deps.setTimer ?? defaultSetTimer)(delay, () => abort("expired"));
    } catch {
      abort("wait-failed");
    }

    let result: WaitResult;
    try {
      result = await raceAbort(waitPromise, controller.signal);
    } catch {
      const reason = cancelReason ?? "wait-failed";
      if (!cancelReason) abort("wait-failed");
      await retireOnce(cardId, reason);
      return cancelled(reason);
    } finally {
      try {
        cancelTimer?.();
      } catch {
        // Timer cleanup is best effort.
      }
    }

    if (cancelReason || controller.signal.aborted) {
      const reason = cancelReason ?? "cancelled";
      await retireOnce(cardId, reason);
      return cancelled(reason);
    }

    // Validate before reading fields. A malformed adapter is a wait failure, not a run.
    if (!isWaitResult(result)) {
      await retireOnce(cardId, "wait-failed");
      return cancelled("wait-failed");
    }
    if (result.cardId !== cardId) {
      await retireOnce(cardId, "wrong-card");
      return {
        kind: "refused",
        cardId,
        reason: "wrong-card",
        launched: false,
        retire: retireStatus,
      };
    }
    if (result.code !== 0) {
      await retireOnce(cardId, "nonzero-exit");
      return {
        kind: "refused",
        cardId,
        reason: "nonzero-exit",
        launched: false,
        retire: retireStatus,
      };
    }
    if (expired()) {
      await retireOnce(cardId, "expired");
      return {
        kind: "refused",
        cardId,
        reason: "expired",
        launched: false,
        retire: retireStatus,
      };
    }
    if (!isExactApproval(result.stdout, req.card.options[0])) {
      await retireOnce(cardId, "not-option-1");
      return {
        kind: "refused",
        cardId,
        reason: "not-option-1",
        launched: false,
        retire: retireStatus,
      };
    }

    // Final barrier: no launch may begin after a cancellation or expiry.
    if (cancelReason || controller.signal.aborted) {
      const reason = cancelReason ?? "cancelled";
      await retireOnce(cardId, reason);
      return cancelled(reason);
    }
    if (expired()) {
      await retireOnce(cardId, "expired");
      return {
        kind: "refused",
        cardId,
        reason: "expired",
        launched: false,
        retire: retireStatus,
      };
    }

    // Verbatim-script cards must be known retired before any remote action. The
    // lease and cancellation are checked again after the bounded retirement.
    if (req.retireBeforeRun) {
      await retireOnce(cardId, "approved");
      if (retireStatus === "retire-failed") {
        return { kind: "error", cardId, reason: "run-failed", launched: false, retire: retireStatus };
      }
      if (cancelReason || controller.signal.aborted) return cancelled(cancelReason ?? "cancelled");
      if (expired()) {
        return { kind: "refused", cardId, reason: "expired", launched: false, retire: retireStatus };
      }
    }

    // Consume before the runner so a duplicate request cannot reach it.
    entry.launched = true;
    launched = true;
    const argv = req.argv;
    const runPromise = Promise.resolve().then(() => deps.run(argv, controller.signal));
    runPromise.catch(() => {});
    try {
      const runResult = await raceAbort(runPromise, controller.signal);
      if (cancelReason || controller.signal.aborted) {
        const reason = cancelReason ?? "cancelled";
        await retireOnce(cardId, reason);
        return cancelled(reason);
      }
      await retireOnce(cardId, "ran");
      return {
        kind: "ran",
        cardId,
        argv,
        result: runResult,
        launched: true,
        retire: retireStatus,
      };
    } catch {
      if (cancelReason || controller.signal.aborted) {
        const reason = cancelReason ?? "cancelled";
        await retireOnce(cardId, reason);
        return cancelled(reason);
      }
      await retireOnce(cardId, "run-failed");
      return {
        kind: "error",
        cardId,
        reason: "run-failed",
        launched: true,
        retire: retireStatus,
      };
    }
  } finally {
    try {
      external?.removeEventListener("abort", onExternalAbort);
    } catch {
      // Listener cleanup is best effort.
    }
  }
}

const TARGET_NAMESPACES: Readonly<Record<string, string>> = Object.freeze({
  prod01: "duploservices-prod01",
  staging01: "duploservices-staging01",
  dev01: "duploservices-dev01",
});

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function kubectlCommandLines(target: string, scriptNote: string, extraEnv = ""): string[] {
  const namespace = TARGET_NAMESPACES[target];
  if (namespace === undefined) return [];
  return [
    "# Discovers a running, ready ecfx-admin pod:",
    `kubectl --context ${shellQuote(target)} -n ${shellQuote(namespace)} get pods --field-selector=status.phase=Running -o json`,
    `# ${scriptNote}:`,
    `kubectl --context ${shellQuote(target)} -n ${shellQuote(namespace)} exec -i <ready ecfx-admin pod> -- env PYTHONPATH=/app${extraEnv ? ` ${extraEnv}` : ""} python -`,
  ];
}

function commandLines(argv: readonly string[], scriptIndex?: number): string[] {
  const [tag, target] = argv;
  if (tag === "dev01-python-readonly-approval" && target === "dev01") {
    return ["# Session approval for read-only dev01 Python scripts; nothing runs on this approval."];
  }
  if ((tag === "dev01-python-exec" || tag === "dev01-python-exec-readonly") && target === "dev01") {
    const extraEnv = tag === "dev01-python-exec-readonly" ? "PGOPTIONS='-c default_transaction_read_only=on'" : "";
    const lines = kubectlCommandLines(target, "Sends the Python script below on stdin", extraEnv);
    if (lines.length > 0) return lines;
  }
  if ((tag === "ecfx-plan-check" || tag === "ecfx-index-build") && target !== undefined) {
    const lines = kubectlCommandLines(target, "Sends the pinned runner script on stdin");
    if (lines.length > 0) return lines;
  }
  if (scriptIndex !== undefined) {
    return [argv.map((arg, i) => i === scriptIndex ? "<python script on stdin>" : shellQuote(arg)).join(" ")];
  }
  return [argv.map(shellQuote).join(" ")];
}

function sqlStatements(argv: readonly string[]): string[] {
  const raw = argv.find((arg) => arg.startsWith("sql="));
  if (raw === undefined) return [];
  return raw.slice("sql=".length)
    .split(" ; ")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
    .map((statement) => statement.endsWith(";") ? statement : `${statement};`);
}

function buildCard(
  requestId: number, expiresAt: number, argv: readonly string[], note?: string, question?: string,
  scriptIndex?: number, script?: string, approveText: string = APPROVE_OPTION_TEXT,
  declineText: string = DECLINE_OPTION_TEXT,
): Card {
  const options = Object.freeze([
    approveText,
    declineText,
  ]) as readonly [string, string];
  const shownArgv = scriptIndex === undefined ? argv : argv.map((arg, i) =>
    i === scriptIndex ? "script-base64=<omitted; exact source below>" : arg);
  const lines: string[] = [
    "## What this does",
    note ?? "Runs the exact command below once with the frozen arguments under Details.",
    "",
    "## Command",
    "```bash",
    ...commandLines(argv, scriptIndex),
    "```",
  ];
  if (script !== undefined) {
    lines.push("", "## Script", ...scriptCardBlock(script));
  }
  const statements = sqlStatements(argv);
  if (statements.length > 0) {
    lines.push("", "## SQL", "```sql", ...statements, "```");
  }
  lines.push(
    "",
    "## Details",
    `Request ${requestId}; lease ends at ${expiresAt} (epoch ms).`,
    "",
    script === undefined
      ? "Frozen argv (JSON array; the decoded array elements are exactly what the runner receives):"
      : "Frozen argv (JSON array; encoded script omitted, exact source above):",
    "```json",
    JSON.stringify(shownArgv),
    "```",
    "",
    "- The deck records the selected option, not an author.",
    "- This is not authentication and not a sandbox.",
    "- The gate does not enforce no-shell/no-stdin; those are runner obligations.",
  );
  return Object.freeze({
    question: question ?? "Run this exact command once?",
    options,
    context: lines.join("\n"),
    source: CARD_SOURCE,
  });
}

/** Fits the deck's 64 KiB context even with adversarial Markdown fence runs. */
export const MAX_REVIEW_SCRIPT_BYTES = 24 * 1024;
export const SCRIPT_ARG_PREFIX = "script-base64=";

/** Only display-safe UTF-8 is accepted; no newline normalization or lossy encoding. */
export function isReviewScript(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  const bytes = Buffer.from(value, "utf8");
  return bytes.length <= MAX_REVIEW_SCRIPT_BYTES && bytes.toString("utf8") === value &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.replace(/[\t\n]/g, ""));
}

export function decodeReviewScript(arg: string): string {
  if (typeof arg !== "string" || !arg.startsWith(SCRIPT_ARG_PREFIX)) throw new ApprovalError("bad-script");
  const encoded = arg.slice(SCRIPT_ARG_PREFIX.length);
  if (encoded.length === 0 || encoded.length > Math.ceil(MAX_REVIEW_SCRIPT_BYTES / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new ApprovalError("bad-script");
  }
  const bytes = Buffer.from(encoded, "base64");
  const text = bytes.toString("utf8");
  if (bytes.toString("base64") !== encoded || !isReviewScript(text) || !bytes.equals(Buffer.from(text, "utf8"))) {
    throw new ApprovalError("bad-script");
  }
  return text;
}

function scriptCardBlock(script: string): string[] {
  const longest = (char: string) => {
    let run = 0, max = 0;
    for (const c of script) { run = c === char ? run + 1 : 0; max = Math.max(max, run); }
    return max;
  };
  const backticks = longest("`");
  const tildes = longest("~");
  const char = backticks <= tildes ? "`" : "~";
  const fence = char.repeat(Math.max(3, Math.min(backticks, tildes) + 1));
  return [
    `Full Python source, exactly ${Buffer.byteLength(script, "utf8")} UTF-8 bytes; final LF ${script.endsWith("\n") ? "present" : "absent"}. The separator before the closing fence is not source:`,
    `${fence}python\n${script}\n${fence}`,
  ];
}

function freezeArgv(input: unknown): readonly string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ApprovalError("bad-argv", "argv must be a non-empty array");
  }
  const copy: string[] = [];
  for (const arg of input) {
    if (typeof arg !== "string" || arg.length === 0) {
      throw new ApprovalError("bad-argv", "argv entries must be non-empty strings");
    }
    for (let i = 0; i < arg.length; i += 1) {
      const code = arg.charCodeAt(i);
      // Fixed ASCII commands only: no control, DEL, bidi, or other non-ASCII bytes.
      if (code < 0x20 || code > 0x7e) {
        throw new ApprovalError(
          "bad-argv",
          "argv entries must be printable ASCII (no control, bidi or non-ASCII bytes)",
        );
      }
    }
    copy.push(arg);
  }
  return Object.freeze(copy);
}

function isCardId(id: string): boolean {
  // Reject leading zeros so `D-01` cannot alias `D-1`.
  return /^D-[1-9]\d*$/.test(id);
}

/** Accept the documented line with at most one final LF; reject notes, CRLF and extra lines. */
function isExactApproval(stdout: string, approveText: string): boolean {
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  return line === `answered: 1 — ${approveText}` && !line.includes("\r") && !line.includes("\n");
}

function isWaitResult(value: unknown): value is WaitResult {
  if (value === null || typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.cardId === "string" &&
    (result.code === null ||
      (typeof result.code === "number" && Number.isInteger(result.code))) &&
    typeof result.stdout === "string"
  );
}

function cardIdFromError(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  const id = (error as { readonly cardId?: unknown }).cardId;
  return typeof id === "string" && isCardId(id) ? id : null;
}

function idOf(ref: unknown): string {
  if (ref === null || typeof ref !== "object") return "";
  const id = (ref as { readonly id?: unknown }).id;
  return typeof id === "string" ? id : "";
}

function readClock(deps: Deps): number {
  let now: unknown;
  try {
    now = deps.now();
  } catch {
    throw new ApprovalError("bad-clock", "clock is not readable");
  }
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new ApprovalError("bad-clock", "clock must return a finite number");
  }
  return now;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ApprovalError("aborted", "signal aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ApprovalError("aborted", "signal aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function defaultSetTimer(ms: number, fn: () => void): () => void {
  const handle = setTimeout(fn, Math.max(0, Math.min(ms, MAX_TTL_MS)));
  return () => clearTimeout(handle);
}
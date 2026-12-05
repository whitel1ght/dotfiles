// Inert D-1712 production command adapter.
//
// Scope: construct and execute exactly three fixed command families, nothing else:
//   1. dry check:  <pinned preflight> check prod01
//   2. auth:       <pinned preflight> login prod01   (staged on its own deck card)
//   3. read:       <pinned kubectl> --context prod01 --namespace duploservices-prod01 get pods
//                  (or get deployments)                (staged on its own deck card)
//
// The dry check is deliberately a separate API (`check()`, no argv parameter) and the approved
// runner refuses the check vector, so integration cannot pass a dry check off as an auth/read.
//
// Program paths, cwd and environment come only from trusted extension config. Every child gets the
// same sanitized, allowlisted environment, `shell:false`, stdin ignored, a fixed cwd, its own hard
// deadline, one output cap shared by stdout and stderr, and a process-group kill on
// deadline/abort/output-limit. The deadline races process exit and pipe drain together, so the
// promise settles even when a killed child never exits or a pipe never reaches EOF.
//
// The dry check runs only the helper's cache-only `check` mode; it never starts the kubeconfig auth
// plugin or files a card. Auth output is never returned or logged: outcomes carry fixed sentences
// only. Check exit 3 carries fixed, sanitized stale/expired remediation derived only from the
// helper's static allowlisted diagnostic lines. A failed read suppresses stdout and stderr. A
// successful read is labelled untrusted and has terminal control characters escaped, because
// cluster text is not display-safe. This module does not claim a browser prompt will not appear
// during a kubectl read, nor that a deck answer authenticates a human. Those remain
// human/integration concerns.
//
// No CLI or extension registration lives here. Importing the module has no side effects.

import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

export const FIXED_CONTEXT = "prod01";
export const FIXED_NAMESPACE = "duploservices-prod01";
/** Total capture cap shared by stdout and stderr; exceeding it kills the child. */
export const OUTPUT_CAP_BYTES = 64 * 1024;

const CHECK_STALE_LINE =
  "prod-kube-preflight: prod01 cached k8s credential is stale; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight login";
const CHECK_EXPIRED_LINE =
  "prod-kube-preflight: prod01 cached Duplo credentials are expired or missing; run: prod-kube-preflight login";
export const CHECK_STALE_MESSAGE =
  "Duplo sign-in required: cached k8s credential is stale; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run prod-kube-preflight login";
const CHECK_EXPIRED_MESSAGE =
  "Duplo sign-in required: cached Duplo credentials are expired or missing; run prod-kube-preflight login";
const CHECK_LOGIN_REQUIRED_MESSAGE = "Duplo sign-in required: run prod-kube-preflight login";

/** Independent per-operation deadlines. The login budget also leaves room for the helper's own
 * 180 s bound to fire first and return a clean exit 3 instead of being killed externally. */
export const DEADLINES = Object.freeze({
  check: 20_000,
  login: 200_000,
  read: 30_000,
});

export type ReadResource = "pods" | "deployments";

export type TrustedEnv = {
  readonly HOME: string;
  readonly PATH: string;
  readonly TMPDIR: string;
  readonly KUBECONFIG: string;
  readonly PROD_KUBE_PREFLIGHT_CACHE: string;
};

/** Trusted extension config. No field here may ever be populated from model input. */
export type TrustedCommandConfig = {
  /** Absolute path to the tracked prod-kube-preflight helper. */
  readonly preflightPath: string;
  /** Absolute path to kubectl. */
  readonly kubectlPath: string;
  /** Fixed cwd for every child. */
  readonly cwd: string;
  /** The only environment variables any child receives. */
  readonly env: TrustedEnv;
};

export type OperationErrorCode = "bad-config" | "bad-resource";

export class OperationError extends Error {
  readonly code: OperationErrorCode;

  constructor(code: OperationErrorCode, message: string = code) {
    super(message);
    this.name = "OperationError";
    this.code = code;
  }
}

export type SpawnSpec = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell: false;
  readonly stdin: "ignore";
  readonly detached: true;
};

export type ChildExit = {
  readonly code: number | null;
  readonly signal: string | null;
};

/** Minimal child shape; tests supply tiny fakes, production optionally uses `nodeSpawn`. */
export type ChildHandle = {
  readonly pid?: number;
  readonly stdout: AsyncIterable<Uint8Array> | null;
  readonly stderr: AsyncIterable<Uint8Array> | null;
  readonly exited: Promise<ChildExit>;
  kill(signal?: string): void;
};

export type SpawnFn = (spec: SpawnSpec) => ChildHandle;

export type OperationDeps = {
  readonly spawn: SpawnFn;
  /** Injected for deterministic deadline tests; defaults to an unref'd setTimeout. */
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
};

export type CheckOutcome =
  | { readonly kind: "ready"; readonly message: string }
  | { readonly kind: "login-required"; readonly message: string }
  | { readonly kind: "config-error"; readonly message: string }
  | { readonly kind: "timeout"; readonly message: string }
  | { readonly kind: "cancelled"; readonly message: string }
  | { readonly kind: "failed"; readonly code: number | null; readonly message: string };

export type LoginOutcome =
  | { readonly kind: "signed-in"; readonly message: string }
  | { readonly kind: "not-completed"; readonly message: string }
  | { readonly kind: "credential-stale"; readonly message: string }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "timeout"; readonly message: string }
  | { readonly kind: "cancelled"; readonly message: string }
  | { readonly kind: "failed"; readonly code: number | null; readonly message: string };

export type ReadOutcome =
  | {
      readonly kind: "read";
      readonly code: 0;
      /** Cluster-controlled text; callers must not treat it as trusted display text. */
      readonly trust: "untrusted";
      readonly stdout: string;
    }
  | { readonly kind: "output-limit"; readonly message: string }
  | { readonly kind: "timeout"; readonly message: string }
  | { readonly kind: "cancelled"; readonly message: string }
  | { readonly kind: "failed"; readonly code: number | null; readonly message: string };

export type ApprovedOutcome =
  | { readonly kind: "login"; readonly outcome: LoginOutcome }
  | { readonly kind: "read"; readonly resource: ReadResource; readonly outcome: ReadOutcome }
  | {
      readonly kind: "refused";
      readonly reason: "not-fixed-argv" | "check-not-approved" | "aborted";
    };

export type VectorMatch =
  | { readonly kind: "check" }
  | { readonly kind: "login" }
  | { readonly kind: "read"; readonly resource: ReadResource }
  | { readonly kind: "not-fixed" };

export type Operations = {
  /** The only vectors an approval layer may stage. Frozen and derived from trusted config. */
  readonly vectors: {
    readonly check: readonly string[];
    readonly login: readonly string[];
    readonly read: Readonly<Record<ReadResource, readonly string[]>>;
  };
  /** Exact-vector classification, including refusal of lookalikes. */
  classify(argv: readonly string[]): VectorMatch;
  /** Dry, unapproved check. Takes no argv: it always runs the fixed check vector. */
  check(options?: { readonly signal?: AbortSignal }): Promise<CheckOutcome>;
  /** Execute a previously frozen approval snapshot; rechecks it against the fixed vectors. */
  runApproved(argv: readonly string[], signal?: AbortSignal): Promise<ApprovedOutcome>;
};

export function buildCheckArgv(config: TrustedCommandConfig): readonly string[] {
  return freezeArgv([absolutePath("preflightPath", config.preflightPath), "check", FIXED_CONTEXT]);
}

export function buildLoginArgv(config: TrustedCommandConfig): readonly string[] {
  return freezeArgv([absolutePath("preflightPath", config.preflightPath), "login", FIXED_CONTEXT]);
}

export function buildReadArgv(
  config: TrustedCommandConfig,
  resource: ReadResource,
): readonly string[] {
  if (resource !== "pods" && resource !== "deployments") {
    throw new OperationError("bad-resource", "read resource must be pods or deployments");
  }
  return freezeArgv([
    absolutePath("kubectlPath", config.kubectlPath),
    "--context",
    FIXED_CONTEXT,
    "--namespace",
    FIXED_NAMESPACE,
    "get",
    resource,
  ]);
}

/** The exact environment every child receives: nothing ambient is inherited. */
export function sanitizeEnv(config: TrustedCommandConfig): Readonly<Record<string, string>> {
  const source = config && typeof config === "object" ? config.env : undefined;
  if (!source || typeof source !== "object") {
    throw new OperationError("bad-config", "env is required");
  }
  return Object.freeze({
    HOME: envValue("HOME", source.HOME),
    PATH: envValue("PATH", source.PATH),
    TMPDIR: envValue("TMPDIR", source.TMPDIR),
    KUBECONFIG: envValue("KUBECONFIG", source.KUBECONFIG),
    PROD_KUBE_PREFLIGHT_CACHE: envValue(
      "PROD_KUBE_PREFLIGHT_CACHE",
      source.PROD_KUBE_PREFLIGHT_CACHE,
    ),
  });
}

export function classifyCommand(
  config: TrustedCommandConfig,
  argv: readonly string[],
): VectorMatch {
  return classifyVectors(
    {
      check: buildCheckArgv(config),
      login: buildLoginArgv(config),
      read: {
        pods: buildReadArgv(config, "pods"),
        deployments: buildReadArgv(config, "deployments"),
      },
    },
    argv,
  );
}

export function createOperations(
  config: TrustedCommandConfig,
  deps: OperationDeps,
): Operations {
  if (!deps || typeof deps.spawn !== "function") {
    throw new OperationError("bad-config", "a spawn function is required");
  }
  const cwd = absolutePath("cwd", config.cwd);
  const env = sanitizeEnv(config);
  const vectors = Object.freeze({
    check: buildCheckArgv(config),
    login: buildLoginArgv(config),
    read: Object.freeze({
      pods: buildReadArgv(config, "pods"),
      deployments: buildReadArgv(config, "deployments"),
    }),
  });

  async function check(options: { readonly signal?: AbortSignal } = {}): Promise<CheckOutcome> {
    const result = await execute({
      argv: vectors.check,
      cwd,
      env,
      deadlineMs: DEADLINES.check,
      signal: options.signal,
      deps,
    });
    return mapCheck(result);
  }

  async function runApproved(
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<ApprovedOutcome> {
    if (signal?.aborted) return { kind: "refused", reason: "aborted" };

    const match = classifyVectors(vectors, argv);
    if (match.kind === "not-fixed") return { kind: "refused", reason: "not-fixed-argv" };
    if (match.kind === "check") return { kind: "refused", reason: "check-not-approved" };

    if (match.kind === "login") {
      const result = await execute({
        argv: vectors.login,
        cwd,
        env,
        deadlineMs: DEADLINES.login,
        signal,
        deps,
      });
      return { kind: "login", outcome: mapLogin(result) };
    }

    const result = await execute({
      argv: vectors.read[match.resource],
      cwd,
      env,
      deadlineMs: DEADLINES.read,
      signal,
      deps,
    });
    return { kind: "read", resource: match.resource, outcome: mapRead(result) };
  }

  function classify(argv: readonly string[]): VectorMatch {
    return classifyVectors(vectors, argv);
  }

  return { vectors, classify, check, runApproved };
}

/**
 * Thin real adapter, kept optional and unregistered. `createOperations` requires an explicit
 * spawn, so this is only used when an integration deliberately wires it in.
 */
export function nodeSpawn(spec: SpawnSpec): ChildHandle {
  const program = spec.argv[0];
  if (!program || !isAbsolute(program)) {
    throw new OperationError("bad-config", "argv must start with an absolute program path");
  }
  const child = spawn(program, spec.argv.slice(1), {
    cwd: spec.cwd,
    env: { ...spec.env },
    shell: false,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<ChildExit>((resolve) => {
    let settled = false;
    const settle = (exit: ChildExit) => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
    child.once("error", () => settle({ code: null, signal: "spawn-error" }));
    child.once("close", (code, signal) => settle({ code, signal }));
  });
  return {
    pid: child.pid,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill: (signal) => {
      try {
        child.kill(signal ?? "SIGKILL");
      } catch {
        // Already gone; the process-group kill in execute() handles the rest.
      }
    },
  };
}

type ExecRequest = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly deps: OperationDeps;
};

type ExecResult = {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly spawnError: boolean;
};

type Capped = { readonly text: string; readonly truncated: boolean };

async function execute(req: ExecRequest): Promise<ExecResult> {
  const empty: ExecResult = {
    code: null,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
    spawnError: false,
  };

  if (req.signal?.aborted) return { ...empty, cancelled: true };

  let child: ChildHandle;
  try {
    child = req.deps.spawn(
      Object.freeze({
        argv: req.argv,
        cwd: req.cwd,
        env: req.env,
        shell: false as const,
        stdin: "ignore" as const,
        detached: true as const,
      }),
    );
  } catch {
    return { ...empty, spawnError: true };
  }

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    if (typeof child.pid === "number" && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Fall through to the direct kill.
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already reaped.
    }
  };

  let settled = false;
  let resolveResult: (result: ExecResult) => void = () => {};
  const result = new Promise<ExecResult>((resolve) => {
    resolveResult = resolve;
  });
  let cancelTimer: (() => void) | undefined;

  const onAbort = () => {
    if (settled) return;
    kill();
    finish({ ...empty, cancelled: true });
  };

  function finish(value: ExecResult): void {
    if (settled) return;
    settled = true;
    try {
      cancelTimer?.();
    } catch {
      // Timer cleanup is best effort.
    }
    try {
      req.signal?.removeEventListener("abort", onAbort);
    } catch {
      // Listener cleanup is best effort.
    }
    resolveResult(value);
  }

  // One budget for both pipes, so the total captured text can never exceed the cap.
  const budget = { remaining: OUTPUT_CAP_BYTES };
  const onLimit = () => {
    if (settled) return;
    kill();
    finish({ ...empty, stdoutTruncated: true, stderrTruncated: true });
  };
  const stdoutPromise = readCapped(child.stdout, budget, onLimit);
  const stderrPromise = readCapped(child.stderr, budget, onLimit);

  // Attach rejection handling immediately: a late child error must not become an unhandled
  // rejection after the deadline or an abort has already settled the operation.
  const exitedPromise = Promise.resolve()
    .then(() => child.exited)
    .then(
      (exit) => exit,
      () => ({ code: null, signal: null }) as ChildExit,
    );

  try {
    const setTimer = req.deps.setTimer ?? defaultSetTimer;
    cancelTimer = setTimer(req.deadlineMs, () => {
      if (settled) return;
      kill();
      finish({ ...empty, timedOut: true });
    });
  } catch {
    // Without a working deadline the operation could hang; fail closed now.
    kill();
    finish({ ...empty, timedOut: true });
  }

  if (req.signal && !settled) {
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
  }

  // The deadline/abort promise above always settles; this completion path settles normal exits,
  // including the case where the child exited but a pipe is still open. If a stream never EOFs,
  // the deadline wins and the operation still returns.
  void Promise.all([exitedPromise, stdoutPromise, stderrPromise]).then(
    ([exit, stdout, stderr]) => {
      if (settled) return;
      finish({
        code: exit.code,
        signal: exit.signal,
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        timedOut: false,
        cancelled: false,
        spawnError: exit.signal === "spawn-error",
      });
    },
    () => {
      if (settled) return;
      finish({ ...empty, spawnError: true });
    },
  );

  return result;
}

type Budget = { remaining: number };

async function readCapped(
  stream: AsyncIterable<Uint8Array> | null,
  budget: Budget,
  onLimit: () => void,
): Promise<Capped> {
  if (!stream) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let truncated = false;
  try {
    for await (const chunk of stream) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (bytes.byteLength > budget.remaining) {
        if (budget.remaining > 0) chunks.push(bytes.subarray(0, budget.remaining));
        budget.remaining = 0;
        truncated = true;
        onLimit();
        break;
      }
      chunks.push(bytes);
      budget.remaining -= bytes.byteLength;
    }
  } catch {
    truncated = true;
  }
  return { text: new TextDecoder().decode(concat(chunks)), truncated };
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

function mapCheck(result: ExecResult): CheckOutcome {
  if (result.cancelled) return { kind: "cancelled", message: "preflight check cancelled" };
  if (result.timedOut) return { kind: "timeout", message: "preflight check exceeded its deadline" };
  if (result.spawnError) return { kind: "failed", code: null, message: "preflight check did not start" };
  if (result.stdoutTruncated || result.stderrTruncated) {
    return { kind: "failed", code: result.code, message: "preflight check output exceeded the cap" };
  }
  switch (result.code) {
    case 0:
      return { kind: "ready", message: "cached credentials are usable" };
    case 3:
      return { kind: "login-required", message: checkLoginRemediation(result.stderr) };
    case 2:
      return { kind: "config-error", message: "preflight configuration error; nothing ran" };
    default:
      return {
        kind: "failed",
        code: result.code,
        message: "preflight check failed; output suppressed",
      };
  }
}

function mapLogin(result: ExecResult): LoginOutcome {
  if (result.cancelled) return { kind: "cancelled", message: "Duplo sign-in cancelled" };
  if (result.timedOut) return { kind: "timeout", message: "Duplo sign-in exceeded its deadline" };
  if (result.spawnError) return { kind: "failed", code: null, message: "Duplo sign-in did not start" };
  if (result.stdoutTruncated || result.stderrTruncated) {
    return {
      kind: "failed",
      code: result.code,
      message: "Duplo sign-in output exceeded the cap; output suppressed",
    };
  }
  switch (result.code) {
    case 0:
      return { kind: "signed-in", message: "Duplo sign-in completed" };
    case 3:
      if (hasStaticLine(result.stderr, "prod-kube-preflight: prod01 sign-in did not complete within 180s")) {
        return { kind: "timeout", message: "Duplo sign-in exceeded its deadline" };
      }
      if (LOGIN_CREDENTIAL_LINES.some((line) => hasStaticLine(result.stderr, line))) {
        return { kind: "credential-stale", message: "cached credential still stale or unverifiable" };
      }
      return {
        kind: "not-completed",
        message: "Duplo sign-in was not completed by a human; nothing ran",
      };
    case 2:
      return { kind: "refused", message: "Duplo sign-in command was refused; output suppressed" };
    default:
      return {
        kind: "failed",
        code: result.code,
        message: "Duplo sign-in failed; output suppressed",
      };
  }
}

function mapRead(result: ExecResult): ReadOutcome {
  if (result.cancelled) return { kind: "cancelled", message: "kubectl read cancelled" };
  if (result.timedOut) return { kind: "timeout", message: "kubectl read exceeded its deadline" };
  if (result.spawnError) return { kind: "failed", code: null, message: "kubectl read did not start" };
  if (result.stdoutTruncated || result.stderrTruncated) {
    return { kind: "output-limit", message: "kubectl output exceeded the cap; output suppressed" };
  }
  if (result.code === 0) {
    return {
      kind: "read",
      code: 0,
      trust: "untrusted",
      stdout: sanitizeForDisplay(result.stdout),
    };
  }
  return {
    kind: "failed",
    code: result.code,
    message: "kubectl read failed; output suppressed",
  };
}

const LOGIN_CREDENTIAL_LINES = [
  "prod-kube-preflight: prod01 sign-in returned a credential with no verifiable JWT expiry; not ready",
  "prod-kube-preflight: prod01 sign-in returned an expired credential; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight login",
  "prod-kube-preflight: prod01 sign-in completed but the cached k8s credential is still stale; nothing was removed; delete the stale k8s-creds.json in the Duplo cache dir, then run: prod-kube-preflight check",
  "prod-kube-preflight: prod01 sign-in completed but the local cache is still expired or missing; run: prod-kube-preflight check",
] as const;

function checkLoginRemediation(stderr: string): string {
  if (hasStaticLine(stderr, CHECK_STALE_LINE)) return CHECK_STALE_MESSAGE;
  if (hasStaticLine(stderr, CHECK_EXPIRED_LINE)) return CHECK_EXPIRED_MESSAGE;
  return CHECK_LOGIN_REQUIRED_MESSAGE;
}

function hasStaticLine(text: string, line: string): boolean {
  for (const candidate of text.split(/\r?\n/)) {
    if (candidate === line) return true;
  }
  return false;
}

/** Escape terminal control characters while keeping normal line structure readable. */
function sanitizeForDisplay(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a) {
      out += char;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
      continue;
    }
    out += char;
  }
  return out;
}

function classifyVectors(
  vectors: {
    readonly check: readonly string[];
    readonly login: readonly string[];
    readonly read: Readonly<Record<ReadResource, readonly string[]>>;
  },
  argv: readonly string[],
): VectorMatch {
  if (!Array.isArray(argv)) return { kind: "not-fixed" };
  if (sameArgv(argv, vectors.check)) return { kind: "check" };
  if (sameArgv(argv, vectors.login)) return { kind: "login" };
  if (sameArgv(argv, vectors.read.pods)) return { kind: "read", resource: "pods" };
  if (sameArgv(argv, vectors.read.deployments)) return { kind: "read", resource: "deployments" };
  return { kind: "not-fixed" };
}

function sameArgv(left: readonly string[], right: readonly string[]): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function freezeArgv(argv: string[]): readonly string[] {
  return Object.freeze(argv);
}

function absolutePath(label: string, value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !isAbsolute(value) ||
    /[\0\n\r]/.test(value)
  ) {
    throw new OperationError("bad-config", `${label} must be an absolute path`);
  }
  return value;
}

function envValue(key: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new OperationError("bad-config", `${key} must be a non-empty environment value`);
  }
  return value;
}

function defaultSetTimer(ms: number, fn: () => void): () => void {
  const handle = setTimeout(fn, ms);
  if (typeof handle === "object" && handle !== null && "unref" in handle) handle.unref();
  return () => clearTimeout(handle);
}
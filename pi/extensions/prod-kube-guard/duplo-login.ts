// Standalone Duplo browser sign-in. No kubeconfig, cache inspection or cluster read.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

import type { ApprovalGate, CancelReason } from "./approval.ts";
import { APPROVAL_TTL_MS } from "./workflow.ts";

export const DUPLO_LOGIN_TOOL_NAME = "duplo_login";
export type DuploTarget = "prod01" | "staging01" | "dev01";
export const DUPLO_LOGIN_DEADLINE_MS = 180_000;

// Verified against the team duploctl skill. Neither model input nor local configuration
// contributes a host, tenant, executable or argument to these frozen vectors.
const BINARY = "/opt/homebrew/bin/duploctl";
export const LOGIN_VECTORS: Readonly<Record<DuploTarget, readonly string[]>> = Object.freeze({
  prod01: Object.freeze([
    BINARY, "jit", "k8s", "--host", "https://duplo.cloud-prod.ecfxglobal.net/",
    "--tenant", "prod01", "--interactive",
  ]),
  staging01: Object.freeze([
    BINARY, "jit", "k8s", "--host", "https://duplo.cloud.ecfxglobal.net/",
    "--tenant", "staging01", "--interactive",
  ]),
  dev01: Object.freeze([
    BINARY, "jit", "k8s", "--host", "https://duplo.cloud.ecfxglobal.net/",
    "--tenant", "dev01", "--interactive",
  ]),
});

export function isDuploTarget(value: unknown): value is DuploTarget {
  return value === "prod01" || value === "staging01" || value === "dev01";
}

function sameArgv(left: readonly string[], right: readonly string[]): boolean {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  for (let i = 0; i < right.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function matchLoginVector(argv: readonly string[]): DuploTarget | null {
  for (const target of ["prod01", "staging01", "dev01"] as const) {
    if (sameArgv(argv, LOGIN_VECTORS[target])) return target;
  }
  return null;
}

type LoginExit = { readonly code: number | null; readonly signal: string | null };
type LoginChild = { readonly pid?: number; readonly exited: Promise<LoginExit>; kill(): void };
export type LoginSpawnSpec = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell: false;
  readonly detached: true;
  readonly stdio: readonly ["ignore", "ignore", "ignore"];
};
export type LoginSpawn = (spec: LoginSpawnSpec) => LoginChild;
export type LoginRunOutcome = {
  readonly kind: "duplo-login";
  readonly target: DuploTarget;
  readonly status: "completed" | "failed" | "timeout" | "cancelled";
};

export function nodeLoginSpawn(spec: LoginSpawnSpec): LoginChild {
  const child = spawn(spec.argv[0], spec.argv.slice(1), {
    cwd: spec.cwd,
    env: { ...spec.env },
    shell: false,
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const exited = new Promise<LoginExit>((resolve) => {
    child.once("error", () => resolve({ code: null, signal: "spawn-error" }));
    child.once("close", (code: number | null, signal: string | null) => resolve({ code, signal }));
  });
  return {
    pid: child.pid,
    exited,
    kill() { try { child.kill("SIGKILL"); } catch { /* already gone */ } },
  };
}

export function createLoginRunner(config: { readonly home: string; readonly tmp: string }, deps: {
  readonly spawn: LoginSpawn;
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
}) {
  for (const value of [config.home, config.tmp]) {
    if (typeof value !== "string" || !isAbsolute(value) || /[\0\r\n]/.test(value)) {
      throw new Error("duplo-login: invalid trusted local path");
    }
  }
  const cwd = config.home;
  // Deliberately omit all DUPLO_*, duplo_*, KUBECONFIG, proxy and other ambient values.
  const env = Object.freeze({
    HOME: config.home,
    TMPDIR: config.tmp,
    PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  });

  async function runApproved(argv: readonly string[], signal: AbortSignal): Promise<LoginRunOutcome | null> {
    const target = matchLoginVector(argv);
    if (!target) return null;
    const outcome = (status: LoginRunOutcome["status"]): LoginRunOutcome => ({ kind: "duplo-login", target, status });
    if (signal.aborted) return outcome("cancelled");
    let child: LoginChild;
    try {
      child = deps.spawn(Object.freeze({
        argv: LOGIN_VECTORS[target], cwd, env, shell: false, detached: true,
        stdio: Object.freeze(["ignore", "ignore", "ignore"] as const),
      }));
    } catch {
      return outcome("failed");
    }

    return new Promise<LoginRunOutcome>((resolve) => {
      let settled = false;
      let clearTimer: (() => void) | undefined;
      const finish = (status: LoginRunOutcome["status"], kill = false) => {
        if (settled) return;
        settled = true;
        if (kill) {
          if (typeof child.pid === "number" && Number.isInteger(child.pid) && child.pid > 0) {
            try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
          }
          try { child.kill(); } catch { /* already gone */ }
        }
        try { clearTimer?.(); } catch { /* best effort */ }
        signal.removeEventListener("abort", onAbort);
        resolve(outcome(status));
      };
      const onAbort = () => finish("cancelled", true);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      if (!settled) {
        try {
          const setTimer = deps.setTimer ?? ((ms: number, fn: () => void) => {
            const timer = setTimeout(fn, ms);
            if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
            return () => clearTimeout(timer);
          });
          clearTimer = setTimer(DUPLO_LOGIN_DEADLINE_MS, () => finish("timeout", true));
          if (settled) clearTimer();
        } catch {
          finish("timeout", true);
        }
      }
      Promise.resolve(child.exited).then(
        (exit) => finish(exit?.code === 0 && exit.signal === null ? "completed" : "failed"),
        () => finish("failed"),
      );
    });
  }
  return Object.freeze({ runApproved });
}

export type DuploLoginResult =
  | { readonly kind: "completed"; readonly target: DuploTarget; readonly cardId: string; readonly message: string }
  | { readonly kind: "blocked"; readonly reason: string; readonly message: string };

export function createLoginWorkflow(gate: ApprovalGate, ttlMs = APPROVAL_TTL_MS) {
  let active: AbortController | null = null;
  let devSignedIn = false;
  let generation = 0;
  function cancel(reason: CancelReason = "cancelled") {
    if (!active) return;
    active.abort(reason);
  }
  async function run(target: DuploTarget, signal?: AbortSignal): Promise<DuploLoginResult> {
    const blocked = (reason: string, message: string): DuploLoginResult => ({ kind: "blocked", reason, message });
    if (!isDuploTarget(target)) return blocked("bad-target", "Refused: target must be exactly prod01, staging01 or dev01. Nothing ran.");
    if (active) return blocked("busy", "Blocked: a Duplo sign-in is already in progress. Nothing else ran.");
    if (target === "dev01") devSignedIn = false;
    const currentGeneration = generation;
    const controller = new AbortController();
    active = controller;
    const onAbort = () => cancel();
    try {
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) return blocked("cancelled", "Cancelled: Duplo sign-in stopped. No fallback was attempted; check the deck if a card was being filed.");
      const argv = LOGIN_VECTORS[target];
      const approval = await gate.request({
        argv,
        ttlMs,
        question: `Start Duplo browser sign-in for ${target}?`,
        note: `Option 1 starts ${target} Duplo sign-in; the human completes browser OAuth if prompted. Cached authentication may skip the browser.`,
      }, { signal: controller.signal });
      if (approval.retire === "retire-failed") return blocked("card-not-retired", "Stopped: the approval card may still be open. Check the deck before trying again.");
      if (controller.signal.aborted) return blocked("cancelled", "Cancelled: Duplo sign-in stopped. No fallback was attempted; check the deck if a card was being filed.");
      if (approval.kind !== "ran") {
        const reason = approval.kind === "cancelled" || approval.kind === "refused" ? approval.reason : "approval-error";
        return blocked(reason, "Stopped: Duplo sign-in was not approved or the approval expired or failed. No fallback was attempted.");
      }
      const result = approval.result as Partial<LoginRunOutcome> | null;
      if (!sameArgv(approval.argv, argv) || !result || result.kind !== "duplo-login" || result.target !== target) {
        return blocked("unexpected", "Stopped: the approved sign-in result did not match the fixed target.");
      }
      if (result.status !== "completed") {
        const reason = result.status === "timeout" || result.status === "cancelled" ? result.status : "failed";
        return blocked(reason, "Stopped: Duplo sign-in failed, timed out or was cancelled. Output was suppressed; no fallback was attempted.");
      }
      if (target === "dev01" && generation === currentGeneration) devSignedIn = true;
      return {
        kind: "completed", target, cardId: approval.cardId,
        message: `${target} Duplo sign-in command exited successfully. Cached authentication may have skipped the browser; credential validity was not inspected.`,
      };
    } catch {
      return blocked(controller.signal.aborted ? "cancelled" : "approval-error", "Stopped: Duplo sign-in could not complete. No fallback was attempted; check the deck.");
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (active === controller) active = null;
    }
  }
  return Object.freeze({
    run, cancel, current: () => active !== null,
    hasDevSignIn: () => devSignedIn,
    forgetDevSignIn: () => { generation += 1; devSignedIn = false; },
  });
}

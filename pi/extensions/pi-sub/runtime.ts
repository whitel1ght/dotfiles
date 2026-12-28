// Watching owned subagents and waking the main session: delivery of finished
// runs, idle flags, the hard timeout, and stopping a run by signalling its
// process group. Pure logic plus process signalling — `send` and the clocks
// are parameters, so Task 6 can wire this to the pi extension API.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, watch } from "node:fs";
import { join } from "node:path";

import { byStartedAt, tailLines } from "./helpers.ts";
import {
  atomicWrite,
  atomicWriteNoReplace,
  isDelivered,
  listAgents,
  markDelivered,
  owned,
  parseExit,
  readExit,
  readMeta,
  stateDir,
  validOwnerSession,
  VANISHED_EXIT,
  writeMeta,
  type Exit,
  type Meta,
} from "./state.ts";

const STDERR_CHARS = 200;
/** The result tail the wake carries: enough to act on without a tool call. */
const WAKE_TAIL_LINES = 30;
const WAKE_TAIL_CHARS = 2500;
const TRUNCATED = "\n… (truncated)";

export const WAKE_CUSTOM_TYPE = "pi-sub";
export const WAKE_DETAILS_VERSION = 2;
export const LEGACY_WAKE_DETAILS_VERSION = 1;
export const RESULT_DETAILS_VERSION = 1;

export type WakeStatus = "done" | "failed" | "stopped";

export type WakeBlockBase = {
  id: string;
  ended_at: string;
  /** Inclusive UTF-16 offset into the message content string. */
  start: number;
  /** Exclusive UTF-16 offset into the message content string. */
  end: number;
};

export type WakeBlock = WakeBlockBase & {
  role: string;
  status: WakeStatus;
  model: string;
  label: string;
};

export type RedactedWakeBlock = WakeBlockBase & { redacted: true };
export type ParsedWakeBlock = WakeBlock | RedactedWakeBlock;
export type WakeDetails = { version: 2; blocks: WakeBlock[] };
export type ParsedWakeDetails =
  | { version: 1; blocks: WakeBlockBase[] }
  | { version: 2; blocks: ParsedWakeBlock[] };

export type SubagentResultDetails = {
  version: 1;
  id: string;
  terminal: boolean;
  status: WakeStatus | "running";
  ended_at?: string;
  /** True only when the complete nonempty result of a successful done run was returned or proven. */
  complete: boolean;
  /** True only when a canonical unredacted v2 wake block on the owner branch already carried the entire result. */
  acknowledged: boolean;
};

export type Send = (text: string, details?: WakeDetails) => void;

/** `ps -E -p <pid> -o command=`: the command line plus its environment. */
export type PsRunner = (pid: number) => string;

export type StopOpts = {
  /** How long to wait between SIGTERM and SIGKILL (default 5 s). */
  graceMs?: number;
  ps?: PsRunner;
};

export type WatcherOpts = {
  /** Poll interval for the polling fallback of fs.watch (default 1 s). */
  pollMs?: number;
  graceMs?: number;
  ps?: PsRunner;
  now?: () => number;
  /** Receives errors the watcher survives (a bad agent dir, a failing send or stop). Default: ignore. */
  onError?: (e: unknown) => void;
  delivery?: DeliveryTracker;
};

const defaultPs: PsRunner = (pid) => {
  const r = spawnSync("ps", ["-E", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return r.status === 0 ? (r.stdout ?? "") : "";
};

function agentDir(id: string): string {
  return join(stateDir(), id);
}

/** How long a cached ps ownership answer is trusted for a live pid. */
const PS_CACHE_MS = 30_000;
/** A gap between sweeps longer than this is the machine asleep. */
const SLEEP_GAP_MS = 60_000;

/** `4m12s` / `2h03m04s` — minutes unpadded, seconds always two digits. */
export function formatDur(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}h${mm}m${ss}s` : `${m}m${ss}s`;
}

function elapsed(m: Meta, endedAt: string): number {
  return Date.parse(endedAt) - Date.parse(m.started_at);
}

/** The `result:`/`activity:` footer line of a wake message (absolute paths). */
function pathsLine(m: Meta): string {
  return `result: ${join(agentDir(m.id), "result.md")}   activity: ${join(agentDir(m.id), "events.jsonl")}`;
}

/** The last lines of result.md, capped; empty when there is no result yet. */
function resultTail(m: Meta): string {
  let text: string;
  try {
    text = readFileSync(join(agentDir(m.id), "result.md"), "utf8");
  } catch {
    // No result.md (a vanished wrapper writes none): nothing to carry.
    return "";
  }
  const tail = tailLines(text, WAKE_TAIL_LINES);
  return tail.length > WAKE_TAIL_CHARS ? `${tail.slice(0, WAKE_TAIL_CHARS - TRUNCATED.length)}${TRUNCATED}` : tail;
}

/** Last non-empty stderr.log line, capped; undefined when there is none. */
function lastStderrLine(id: string): string | undefined {
  try {
    const lines = readFileSync(join(agentDir(id), "stderr.log"), "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.length > 0) return line.slice(0, STDERR_CHARS);
    }
  } catch {
    // No stderr.log yet — nothing to report.
  }
  return undefined;
}

/**
 * The wake message for a finished run: the head line, an `error:` line for a
 * failure, the last lines of the result (so the parent need not read it), then
 * the result and activity paths on their own line.
 */
function wakeTextWithTail(m: Meta, x: Exit, ordinal: number, body: string): string {
  const dur = formatDur(elapsed(m, x.ended_at));
  const model = m.fallback_from ? `${m.model}, fallback from ${m.fallback_from}` : m.model;
  let head: string;
  if (x.how === "done") {
    head = `[pi-sub] #${ordinal} ${m.role} (${model}) done in ${dur} · ${m.label}`;
  } else if (x.how === "stopped") {
    head = `[pi-sub] #${ordinal} ${m.role} (${model}) stopped by ${x.by ?? "unknown"} after ${dur} · ${m.label}`;
  } else {
    const exit = x.code ?? x.signal ?? "unknown";
    // A wrapper that vanished (SIGKILL'd) has no exit code and maybe stale
    // stderr: its own error text is the real reason.
    const detail = x.error ?? x.reason ?? lastStderrLine(m.id) ?? "no stderr output";
    const failure = x.code === 0 ? "failed (no usable final report)" : `failed (exit ${exit})`;
    head = `[pi-sub] #${ordinal} ${m.role} (${model}) ${failure} in ${dur} · ${m.label}\nerror: ${detail}`;
  }
  return `${head}${body ? `\n${body}` : ""}\n${pathsLine(m)}`;
}

export function wakeText(m: Meta, x: Exit, ordinal: number): string {
  return wakeTextWithTail(m, x, ordinal, resultTail(m));
}

/** The full result body as wakeText carries it, or undefined when nonempty/clipping makes it incomplete. */
function fullResultBody(resultText: string | undefined): string | undefined {
  if (typeof resultText !== "string" || resultText.trim().length === 0) return undefined;
  const lines = resultText.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > WAKE_TAIL_LINES) return undefined;
  const body = lines.join("\n");
  return body.length > WAKE_TAIL_CHARS ? undefined : body;
}

/**
 * True only when the owner's current branch has an unredacted structured v2
 * wake block matching this completion's canonical done block, with the actual
 * entire nonempty result (not line- or char-clipped) present in that block.
 */
export function hasFullResultReceipt(
  session: string,
  branch: readonly unknown[],
  m: Meta,
  x: Exit,
  resultText: string | undefined,
  ordinal?: number,
): boolean {
  if (!validOwnerSession(m.owner_session) || !session || session !== m.owner_session || x.how !== "done") return false;
  const body = fullResultBody(resultText);
  if (body === undefined) return false;
  let n = ordinal;
  if (n === undefined) {
    const rank = owned(listAgents(), session).sort(byStartedAt).findIndex((a) => a.id === m.id);
    if (rank < 0) return false;
    n = rank + 1;
  }
  if (!Number.isInteger(n) || n < 1) return false;
  const canonical = wakeTextWithTail(m, x, n, body);
  for (const raw of branch) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; customType?: unknown; content?: unknown; details?: unknown };
    if (entry.type !== "custom_message" || entry.customType !== WAKE_CUSTOM_TYPE || typeof entry.content !== "string") continue;
    const details = parseWakeDetails(entry.details);
    if (details === undefined || details.version !== 2) continue;
    for (const b of details.blocks) {
      if ("redacted" in b) continue;
      if (b.id !== m.id || b.ended_at !== x.ended_at || b.status !== "done") continue;
      if (b.role !== m.role || b.model !== m.model || b.label !== m.label) continue;
      if (b.end > entry.content.length) continue;
      if (entry.content.slice(b.start, b.end) === canonical) return true;
    }
  }
  return false;
}

/** A user flag forwarded to the main session, with how long the agent ran. */
export function flagText(m: Meta, ordinal: number, note: string, now: number = Date.now()): string {
  const running = formatDur(now - Date.parse(m.started_at));
  return `[pi-sub flag] user flagged #${ordinal} ${m.role} (${m.model}, running ${running}): "${note}" — activity: ${join(agentDir(m.id), "events.jsonl")}`;
}

/** An idle agent has produced nothing for `minutes`. */
export function idleText(m: Meta, ordinal: number, minutes: number): string {
  return `[pi-sub idle] #${ordinal} ${m.role} quiet for ${minutes}m · activity: ${join(agentDir(m.id), "events.jsonl")}`;
}

/**
 * Idle: quiet for `idle_minutes` since `lastEventAt` (the events.jsonl mtime),
 * and not already flagged for this quiet spell (`flaggedSince` is the time of
 * the last flag; a new event since then re-arms it). A limit of 0 disables it.
 * Timeout: `max_minutes` since `meta.started_at` minus `asleep_ms` (time the
 * machine slept), so it survives restarts and a closed lid.
 */
export function checkLimits(
  m: Meta,
  lastEventAt: number,
  now: number,
  flaggedSince?: number,
): { idle: boolean; timeout: boolean } {
  const quietMs = now - lastEventAt;
  const idle =
    m.idle_minutes > 0 &&
    quietMs >= m.idle_minutes * 60_000 &&
    (flaggedSince === undefined || lastEventAt > flaggedSince);
  const timeout = m.max_minutes > 0 && now - Date.parse(m.started_at) - (m.asleep_ms ?? 0) >= m.max_minutes * 60_000;
  return { idle, timeout };
}

/** `m` with `gapMs` more time asleep. */
export function addSleep(m: Meta, gapMs: number): Meta {
  return { ...m, asleep_ms: (m.asleep_ms ?? 0) + gapMs };
}

/**
 * True when `pid` is the wrapper of agent `id`: its ps environment must
 * contain `PI_SUB_ID=<id>`. The wrapper is spawned with that variable, so a
 * reused pid never matches and a dead pid prints nothing.
 */
export function ownsPid(pid: number, id: string, ps: PsRunner = defaultPs): boolean {
  const out = ps(pid);
  return new RegExp(`\\bPI_SUB_ID=${id}\\b`).test(out);
}

/**
 * Write a stop request and signal the wrapper's process group: SIGTERM, then
 * SIGKILL after `graceMs` if it is still alive. Resolves once the group is
 * dead. Refuses (throws) when the pid is not our agent, before writing or
 * signalling anything.
 */
export async function stop(id: string, by: "user" | "main" | "timeout", opts: StopOpts = {}): Promise<void> {
  const ps = opts.ps ?? defaultPs;
  const graceMs = opts.graceMs ?? 5000;
  const m = readMeta(id);
  if (!ownsPid(m.pid, m.id, ps)) {
    throw new Error(`pi-sub: pid ${m.pid} is not agent ${id}; not signalling`);
  }
  atomicWrite(
    join(agentDir(id), "stop-request.json"),
    `${JSON.stringify({ by, at: new Date().toISOString() }, null, 2)}\n`,
  );
  killGroup(m.pgid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isPidAlive(m.pid)) {
    await sleep(50);
  }
  if (isPidAlive(m.pid)) {
    killGroup(m.pgid, "SIGKILL");
    // Give the SIGKILL time to land before reporting the group dead.
    for (let i = 0; i < 20 && isPidAlive(m.pid); i++) await sleep(50);
  }
}

/** One finished agent as `deliverPending` collects it: meta, exit, #N. */
type Pending = { m: Meta; x: Exit; ordinal: number };

/**
 * One wake for several finished agents: each keeps its own wake block (number,
 * label, result tail, paths), so nothing is lost against separate wakes. The
 * details carry only versioned completion identity and content offsets.
 */
function wakeBlock(pending: Pending, start: number, end: number): WakeBlock {
  const { m, x } = pending;
  return { id: m.id, ended_at: x.ended_at, role: m.role, status: x.how, model: m.model, label: m.label, start, end };
}

export function wakeMessage(pending: Pending[]): { text: string; details: WakeDetails } {
  if (pending.length === 1) {
    const p = pending[0];
    const text = wakeText(p.m, p.x, p.ordinal);
    return {
      text,
      details: { version: WAKE_DETAILS_VERSION, blocks: [wakeBlock(p, 0, text.length)] },
    };
  }
  const head = `[pi-sub] ${pending.length} subagents finished:\n\n`;
  const parts = pending.map(({ m, x, ordinal }) => wakeText(m, x, ordinal));
  const blocks: WakeBlock[] = [];
  let offset = head.length;
  for (let i = 0; i < parts.length; i++) {
    const end = offset + parts[i].length;
    blocks.push(wakeBlock(pending[i], offset, end));
    offset = end + (i < parts.length - 1 ? 2 : 0);
  }
  return { text: `${head}${parts.join("\n\n")}`, details: { version: WAKE_DETAILS_VERSION, blocks } };
}

const wakeStatuses = new Set<WakeStatus>(["done", "failed", "stopped"]);

export function parseWakeDetails(details: unknown): ParsedWakeDetails | undefined {
  if (!details || typeof details !== "object") return undefined;
  const d = details as { version?: unknown; blocks?: unknown };
  if ((d.version !== LEGACY_WAKE_DETAILS_VERSION && d.version !== WAKE_DETAILS_VERSION) ||
      !Array.isArray(d.blocks) || d.blocks.length === 0) return undefined;
  const blocks: ParsedWakeBlock[] = [];
  let previousEnd = 0;
  for (const raw of d.blocks) {
    if (!raw || typeof raw !== "object") return undefined;
    const b = raw as Record<string, unknown>;
    if (typeof b.id !== "string" || b.id.length === 0) return undefined;
    if (typeof b.ended_at !== "string" || !Number.isFinite(Date.parse(b.ended_at))) return undefined;
    if (!Number.isInteger(b.start) || !Number.isInteger(b.end)) return undefined;
    const start = b.start as number;
    const end = b.end as number;
    if (start < 0 || end <= start || start < previousEnd) return undefined;
    previousEnd = end;
    const base: WakeBlockBase = { id: b.id, ended_at: b.ended_at, start, end };
    if (d.version === LEGACY_WAKE_DETAILS_VERSION) {
      blocks.push(base);
      continue;
    }
    if (b.redacted === true) {
      blocks.push({ ...base, redacted: true });
      continue;
    }
    if (b.redacted !== undefined && b.redacted !== false) return undefined;
    if (typeof b.role !== "string" || b.role.length === 0 ||
        typeof b.status !== "string" || !wakeStatuses.has(b.status as WakeStatus) ||
        typeof b.model !== "string" || b.model.length === 0 ||
        typeof b.label !== "string") return undefined;
    blocks.push({ ...base, role: b.role, status: b.status as WakeStatus, model: b.model, label: b.label });
  }
  return d.version === LEGACY_WAKE_DETAILS_VERSION
    ? { version: 1, blocks: blocks as WakeBlockBase[] }
    : { version: 2, blocks };
}

export function parseSubagentResultDetails(details: unknown): SubagentResultDetails | undefined {
  if (!details || typeof details !== "object") return undefined;
  const d = details as Record<string, unknown>;
  if (d.version !== RESULT_DETAILS_VERSION) return undefined;
  if (typeof d.id !== "string" || !/^[\w-]+$/.test(d.id)) return undefined;
  if (typeof d.terminal !== "boolean" || typeof d.complete !== "boolean" || typeof d.acknowledged !== "boolean") return undefined;
  if (typeof d.status !== "string" || !(d.status === "running" || wakeStatuses.has(d.status as WakeStatus))) return undefined;
  if (d.terminal) {
    if (d.status === "running") return undefined;
    if (typeof d.ended_at !== "string" || !Number.isFinite(Date.parse(d.ended_at))) return undefined;
    if (d.complete && d.status !== "done") return undefined;
    if (d.acknowledged && (!d.complete || d.status !== "done")) return undefined;
  } else {
    if (d.status !== "running" || d.ended_at !== undefined || d.complete || d.acknowledged) return undefined;
  }
  return {
    version: RESULT_DETAILS_VERSION,
    id: d.id,
    terminal: d.terminal,
    status: d.status as SubagentResultDetails["status"],
    ...(d.terminal ? { ended_at: d.ended_at as string } : {}),
    complete: d.complete,
    acknowledged: d.acknowledged,
  };
}

/** In-flight wake suppression; keyed by session, agent id and completion time. */
export class DeliveryTracker {
  private readonly inflight = new Map<string, { session: string; id: string; ended_at: string }>();

  private key(session: string, id: string, ended_at: string): string {
    return `${session}\0${id}\0${ended_at}`;
  }

  has(session: string, id: string, ended_at: string): boolean {
    return this.inflight.has(this.key(session, id, ended_at));
  }

  hasSession(session: string): boolean {
    for (const entry of this.inflight.values()) if (entry.session === session) return true;
    return false;
  }

  add(session: string, items: { id: string; ended_at: string }[]): void {
    for (const { id, ended_at } of items) {
      this.inflight.set(this.key(session, id, ended_at), { session, id, ended_at });
    }
  }

  forget(session: string, id: string, ended_at?: string): void {
    for (const [key, entry] of this.inflight) {
      if (entry.session === session && entry.id === id && (ended_at === undefined || entry.ended_at === ended_at)) {
        this.inflight.delete(key);
      }
    }
  }

  release(session: string): void {
    for (const [key, entry] of this.inflight) {
      if (entry.session === session) this.inflight.delete(key);
    }
  }

  keepOnly(session: string): void {
    for (const [key, entry] of this.inflight) {
      if (entry.session !== session) this.inflight.delete(key);
    }
  }

  clear(): void {
    this.inflight.clear();
  }
}

const defaultDeliveries = new Map<string, DeliveryTracker>();
function defaultDelivery(): DeliveryTracker {
  const root = stateDir();
  let tracker = defaultDeliveries.get(root);
  if (tracker === undefined) {
    tracker = new DeliveryTracker();
    defaultDeliveries.set(root, tracker);
  }
  return tracker;
}

function pendingExits(session: string): Pending[] {
  const mine = owned(listAgents(), session).sort(byStartedAt);
  const pending: Pending[] = [];
  mine.forEach((m, index) => {
    if (isDelivered(m.id)) return;
    const x = readExit(m.id);
    if (x === undefined) return;
    pending.push({ m, x, ordinal: index + 1 });
  });
  return pending;
}

function confirmPending(
  session: string,
  pending: Pending[],
  branch: readonly unknown[],
  tracker?: DeliveryTracker,
): Set<string> {
  const confirmed = new Set<string>();
  if (pending.length === 0) return confirmed;
  const wanted = new Map(pending.map(({ m, x }) => [`${m.id}\0${x.ended_at}`, m.id]));
  for (const raw of branch) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; customType?: unknown; content?: unknown; details?: unknown };
    if (entry.type !== "custom_message" || entry.customType !== WAKE_CUSTOM_TYPE) continue;
    if (typeof entry.content !== "string") continue;
    const details = parseWakeDetails(entry.details);
    if (details === undefined) continue;
    for (const b of details.blocks) {
      if (b.end > entry.content.length) continue;
      const id = wanted.get(`${b.id}\0${b.ended_at}`);
      if (id !== undefined) confirmed.add(id);
    }
  }
  for (const id of confirmed) {
    markDelivered(id);
    tracker?.forget(session, id);
  }
  return confirmed;
}

/** Ack only pending owned real exits whose completion appears on the current branch. */
export function confirmPersistedWakes(
  session: string,
  branch: readonly unknown[],
  tracker?: DeliveryTracker,
): string[] {
  return [...confirmPending(session, pendingExits(session), branch, tracker)];
}

/**
 * Deliver every owned, exited, undelivered agent not already in flight, oldest
 * first, in ONE wake message. Sending does not mark delivery; the delivered
 * marker is written only once the matching custom_message is on the session
 * branch. A failed synchronous send records nothing so it can retry. Returns
 * the messages that were sent (at most one).
 */
export function deliverPending(
  session: string,
  send: Send,
  opts: { delivery?: DeliveryTracker; getBranch?: () => readonly unknown[] } = {},
): string[] {
  const pending = pendingExits(session);
  if (pending.length === 0) return [];
  const delivery = opts.delivery ?? defaultDelivery();
  const confirmed = new Set<string>();
  const getBranch = opts.getBranch;
  if (getBranch !== undefined) {
    for (const id of confirmPending(session, pending, getBranch(), delivery)) confirmed.add(id);
  }
  const unsent = pending.filter(({ m, x }) => !confirmed.has(m.id) && !delivery.has(session, m.id, x.ended_at));
  if (unsent.length === 0) return [];
  const { text, details } = wakeMessage(unsent);
  send(text, details);
  delivery.add(session, unsent.map(({ m, x }) => ({ id: m.id, ended_at: x.ended_at })));
  return [text];
}

/**
 * Ruling 6: a SIGKILL'd wrapper cannot write exit.json, so the Watcher writes
 * it for an owned agent whose wrapper pid is not ours any more, then delivers
 * normally.
 */
export function recordWrapperVanished(id: string, now: Date = new Date()): Exit {
  const existing = readExit(id);
  if (existing !== undefined) return existing;
  let ownerSession: string | undefined;
  try {
    const m = readMeta(id);
    if (validOwnerSession(m.owner_session)) ownerSession = m.owner_session;
  } catch {
    // A missing or unreadable meta leaves the exit without a frozen owner.
  }
  const exit: Exit = {
    code: null,
    signal: null,
    ended_at: now.toISOString(),
    how: "failed",
    reason: "interrupted",
    error: "wrapper vanished",
    ...(ownerSession !== undefined ? { owner_session: ownerSession } : {}),
  };
  const path = join(agentDir(id), "exit.json");
  const data = `${JSON.stringify(exit, null, 2)}\n`;
  if (atomicWriteNoReplace(path, data)) return exit;
  // Another writer published a record first; a valid exit always wins.
  const raced = readExit(id);
  if (raced !== undefined) return raced;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`pi-sub: cannot confirm malformed exit.json for ${id}`, { cause: err });
  }
  const real = parseExit(raw);
  if (real !== undefined) return real;
  if (atomicWriteNoReplace(join(agentDir(id), VANISHED_EXIT), data)) return exit;
  const published = readExit(id);
  if (published !== undefined) return published;
  throw new Error(`pi-sub: cannot publish vanished exit for ${id}`);
}

/** mtime of events.jsonl, or the agent's start when no event ever arrived. */
function lastEventAt(m: Meta): number {
  try {
    return statSync(join(agentDir(m.id), "events.jsonl")).mtimeMs;
  } catch {
    return Date.parse(m.started_at);
  }
}

/**
 * Follows the owned running agents: fs.watch on the state dir plus a poll,
 * delivers any exit as it appears (also ones recorded while this session was
 * down), flags an idle agent once per quiet spell, and stops it at the
 * timeout cap. `onChange` fires whenever anything about the owned agents
 * changed, so the UI layer can redraw.
 */
export class Watcher {
  private readonly session: string;
  private readonly onChange: (agents: Meta[]) => void;
  private readonly send: Send;
  private readonly pollMs: number;
  private readonly graceMs: number;
  private readonly ps: PsRunner;
  private readonly now: () => number;
  private readonly onError: (e: unknown) => void;
  private readonly delivery: DeliveryTracker;
  private started = false;
  private sweeping = false;
  activeChildren: number | null = null;
  private lastSweepAt?: number;
  private interval?: ReturnType<typeof setInterval>;
  private fw?: ReturnType<typeof watch>;
  private readonly flagged = new Map<string, number>();
  private readonly seen = new Map<string, string>();
  private readonly psCache = new Map<string, { at: number; owned: boolean }>();
  /** Ids whose timeout stop is in flight: later sweeps skip them until it settles. */
  private readonly stopping = new Set<string>();

  constructor(session: string, onChange: (agents: Meta[]) => void, send: Send, opts: WatcherOpts = {}) {
    this.session = session;
    this.onChange = onChange;
    this.send = send;
    this.pollMs = opts.pollMs ?? 1000;
    this.graceMs = opts.graceMs ?? 5000;
    this.ps = opts.ps ?? defaultPs;
    this.now = opts.now ?? Date.now;
    this.onError = opts.onError ?? (() => {});
    this.delivery = opts.delivery ?? new DeliveryTracker();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    mkdirSync(stateDir(), { recursive: true });
    try {
      this.fw = watch(stateDir(), () => this.safeSweep());
      this.fw.on("error", () => {}); // the poll below is the fallback
    } catch {
      // No fs.watch (or the dir vanished): the poll covers everything.
    }
    this.interval = setInterval(() => this.safeSweep(), this.pollMs);
    this.safeSweep();
  }

  /** Clears every timer and watcher; safe to call repeatedly. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.interval !== undefined) clearInterval(this.interval);
    this.interval = undefined;
    if (this.fw !== undefined) {
      this.fw.close();
      this.fw = undefined;
    }
  }

  /** Never let a rejection escape to an unhandled-rejection crash. */
  private safeSweep(): void {
    this.sweep().catch((e) => this.report(e));
  }

  /** onError may itself throw; a reporting failure is never fatal either. */
  private report(e: unknown): void {
    try {
      this.onError(e);
    } catch {
      // Nothing more we can do with an error about reporting an error.
    }
  }

  /**
   * Is `m`'s wrapper pid still ours? Liveness is probed with kill(pid, 0)
   * (cheap) every sweep; the ps-based check runs at most once per
   * `PS_CACHE_MS` per agent — except for a dead pid, which is always checked
   * immediately, because its pid may have been reused by then.
   */
  private isWrapperOurs(m: Meta, now: number): boolean {
    if (!isPidAlive(m.pid)) return ownsPid(m.pid, m.id, this.ps);
    const cached = this.psCache.get(m.id);
    if (cached !== undefined && now - cached.at < PS_CACHE_MS) return cached.owned;
    const owned = ownsPid(m.pid, m.id, this.ps);
    this.psCache.set(m.id, { at: now, owned });
    return owned;
  }

  /**
   * One owned agent's slice of a sweep: deliver its exit (writing one for a
   * vanished wrapper first), flag idleness, or start the timeout stop. `exit`
   * is the one read at the start of the sweep. Returns whether anything
   * changed, and the exit the agent has now (undefined while it runs). Errors
   * propagate to the per-agent catch in `sweep`, so one bad agent never stops
   * the others.
   */
  private handleAgent(
    m: Meta,
    ordinal: number,
    now: number,
    exit: Exit | undefined,
    eventAt: (m: Meta) => number,
    delivered: (id: string) => boolean,
  ): { changed: boolean; exit?: Exit; wake?: Pending } {
    let x = exit;
    if (x === undefined && !this.stopping.has(m.id)) {
      if (this.isWrapperOurs(m, now)) {
        const lastEvent = eventAt(m);
        const limits = checkLimits(m, lastEvent, now, this.flagged.get(m.id));
        if (limits.timeout) {
          this.stopping.add(m.id);
          // Fire and forget: the next sweeps deliver the exit the wrapper
          // writes. A failing stop is reported, never swallowed.
          stop(m.id, "timeout", { graceMs: this.graceMs, ps: this.ps })
            .catch((e) => this.report(e))
            .finally(() => this.stopping.delete(m.id));
          return { changed: true };
        }
        if (limits.idle) {
          this.flagged.set(m.id, now);
          const minutes = Math.max(0, Math.floor((now - lastEvent) / 60_000));
          this.send(idleText(m, ordinal, minutes));
          return { changed: true };
        }
        return { changed: false };
      }
      x = recordWrapperVanished(m.id, new Date(now));
    }
    if (x === undefined || delivered(m.id)) return { changed: false, exit: x };
    if (this.delivery.has(this.session, m.id, x.ended_at)) return { changed: false, exit: x };
    return { changed: false, exit: x, wake: { m, x, ordinal } };
  }

  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    this.activeChildren = null;
    try {
      let changed = false;
      const now = this.now();
      // A gap over a minute between sweeps is the machine asleep (a dark wake
      // sweeps once in a while): running agents did not run, so the hard
      // timeout must not count it.
      const gapMs = this.lastSweepAt === undefined ? 0 : now - this.lastSweepAt;
      this.lastSweepAt = now;
      const listed = owned(listAgents(), this.session);
      // One exit read per agent per sweep: the sleep check, the limits and the
      // UI signature below all use this snapshot.
      const exits = new Map<string, Exit | undefined>(listed.map((m) => [m.id, readExit(m.id)]));
      const mine = listed.map((m) => {
        if (gapMs <= SLEEP_GAP_MS || exits.get(m.id) !== undefined) return m;
        try {
          const slept = addSleep(m, gapMs);
          writeMeta(slept);
          return slept;
        } catch (e) {
          this.report(e);
          return m;
        }
      });
      const ordinals = new Map([...mine].sort(byStartedAt).map((m, index) => [m.id, index + 1]));
      // Per-sweep reads only: lastEventAt and delivered are shared within this
      // sweep, never cached across sweeps.
      const eventTimes = new Map<string, number>();
      const eventAt = (m: Meta): number => {
        let t = eventTimes.get(m.id);
        if (t === undefined) {
          t = lastEventAt(m);
          eventTimes.set(m.id, t);
        }
        return t;
      };
      const deliveredIds = new Map<string, boolean>();
      const delivered = (id: string): boolean => {
        let d = deliveredIds.get(id);
        if (d === undefined) {
          d = isDelivered(id);
          deliveredIds.set(id, d);
        }
        return d;
      };
      const wakes: Pending[] = [];
      for (const m of mine) {
        // One bad agent dir (corrupt files, a throwing send) must not stop
        // the others.
        try {
          const result = this.handleAgent(m, ordinals.get(m.id)!, now, exits.get(m.id), eventAt, delivered);
          exits.set(m.id, result.exit);
          if (result.changed) changed = true;
          if (result.wake) wakes.push(result.wake);
        } catch (e) {
          this.report(e);
        }
      }
      if (wakes.length > 0) {
        const { text, details } = wakeMessage(wakes);
        try {
          this.send(text, details);
          this.delivery.add(this.session, wakes.map(({ m, x }) => ({ id: m.id, ended_at: x.ended_at })));
          changed = true;
        } catch (e) {
          this.report(e);
          // Keep one bad agent from blocking the other completions in this sweep.
          for (const pending of wakes) {
            const one = wakeMessage([pending]);
            try {
              this.send(one.text, one.details);
              this.delivery.add(this.session, [{ id: pending.m.id, ended_at: pending.x.ended_at }]);
              changed = true;
            } catch (err) {
              this.report(err);
            }
          }
        }
      }
      const active = new Set<string>();
      let running = 0;
      // Anything new (events, exits, deliveries, idle flags) notifies the UI.
      for (const m of mine) {
        if (delivered(m.id)) continue;
        active.add(m.id);
        const exit = exits.get(m.id);
        if (exit === undefined) running++;
        const sig = `${eventAt(m)}|${exit?.how ?? "run"}`;
        if (this.seen.get(m.id) !== sig) {
          this.seen.set(m.id, sig);
          changed = true;
        }
      }
      // Prune the per-agent bookkeeping for agents that are delivered or no
      // longer listed: these maps must not grow for the life of the session.
      for (const map of [this.flagged, this.seen, this.psCache]) {
        for (const id of map.keys()) if (!active.has(id)) map.delete(id);
      }
      this.activeChildren = running;
      if (changed) this.onChange(mine);
    } catch (e) {
      this.report(e); // watching must survive anything a single sweep hits
    } finally {
      this.sweeping = false;
    }
  }
}

function killGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is already gone: nothing to signal.
  }
}

/** kill(pid, 0) liveness probe; EPERM means alive but not signallable. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref(); // never keep the process alive just to finish a stop()
  });
}

import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Meta = {
  id: string;
  role: string;
  model: string;
  label: string;
  task: string;
  cwd: string;
  skills: string[];
  extras: string[];
  pid: number;
  pgid: number;
  started_at: string;
  owner_session: string;
  owner_pid: number;
  /** The pi process that spawned the agent; the decisions deck attaches the agent to that session. */
  parent_pid?: number;
  handoff_from?: string;
  idle_minutes: number;
  max_minutes: number;
  /** Time the machine slept while the agent ran; the hard timeout does not count it. */
  asleep_ms?: number;
  /** Model this run started on when the quota fallback switched it. */
  fallback_from?: string;
  argv: string[];
};

/** Fallback for a vanished wrapper when a malformed exit.json already exists. */
export const VANISHED_EXIT = "exit.vanished.json";

export type Exit = {
  code: number | null;
  signal: string | null;
  ended_at: string;
  how: "done" | "failed" | "stopped";
  by?: "user" | "main" | "timeout";
  reason?: "empty" | "error" | "interrupted";
  error?: string;
  /** The owner when the run finished, frozen against later adoption. */
  owner_session?: string;
};

/** A bounded, printable session id: safe to persist and read back from exit outcomes. */
export function validOwnerSession(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200 &&
    !/[\x00-\x1f\x7f]/.test(value);
}

export function stateDir(): string {
  return process.env.PI_SUB_STATE_DIR ?? join(homedir(), ".local/state/pi-sub");
}

/** `<yyyymmdd-hhmmss>-<4 hex>`: short, sortable, unique. */
export function newId(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  const date = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const time = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${date}-${time}-${hex}`;
}

function agentDir(id: string): string {
  return join(stateDir(), id);
}

/**
 * Parsed metas by agent id, with the signature of the meta.json they came
 * from. Every sweep, render and tool call lists the whole state dir, so a stat
 * per agent (a fraction of a parse) is what keeps listing cheap as history
 * grows. Entries are shared between callers: never mutate a listed Meta.
 */
const metaCache = new Map<string, { sig: string; meta: Meta }>();
/** Parsed exits by agent id, same scheme: a reader per frame never re-parses one. */
const exitCache = new Map<string, { sig: string; exit: Exit }>();
/** The state dir the caches belong to; a different one (tests, sandboxes) starts empty. */
let cacheRoot = "";

/** `<inode>:<mtime>:<size>` of a file: changes on every atomic write. */
function signature(st: { ino: number; mtimeMs: number; size: number }): string {
  return `${st.ino}:${st.mtimeMs}:${st.size}`;
}

/** Drop both caches when the state dir moved (a test sandbox, another host config). */
function resetCaches(dir: string): void {
  if (dir === cacheRoot) return;
  metaCache.clear();
  exitCache.clear();
  cacheRoot = dir;
}

/**
 * Write via a tmp file + rename, so readers never see a partial file. The
 * tmp name is unique per write (pid + uuid), so two concurrent writers never
 * clobber each other's tmp file.
 */
export function atomicWrite(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true, recursive: true });
    throw err;
  }
}

/**
 * Publish a complete file only when the path does not exist yet, via a hard
 * link from a unique temp file. Returns false when another writer won.
 */
export function atomicWriteNoReplace(path: string, data: string): boolean {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data);
    try {
      linkSync(tmp, path);
      return true;
    } catch (err: any) {
      if (err?.code === "EEXIST") return false;
      throw err;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeMeta(m: Meta): void {
  mkdirSync(agentDir(m.id), { recursive: true });
  atomicWrite(join(agentDir(m.id), "meta.json"), `${JSON.stringify(m, null, 2)}\n`);
  metaCache.delete(m.id);
}

export function readMeta(id: string): Meta {
  return JSON.parse(readFileSync(join(agentDir(id), "meta.json"), "utf8")) as Meta;
}

/** Parse and validate an exit record; undefined for malformed content. */
export function parseExit(raw: string): Exit | undefined {
  try {
    const exit = JSON.parse(raw) as Exit;
    if (!exit || !["done", "failed", "stopped"].includes(exit.how) ||
        typeof exit.ended_at !== "string" || !Number.isFinite(Date.parse(exit.ended_at)) ||
        (exit.code !== null && !Number.isInteger(exit.code)) ||
        (exit.signal !== null && typeof exit.signal !== "string") ||
        (exit.how === "done" && (exit.code !== 0 || exit.signal !== null)) ||
        (exit.reason !== undefined && (exit.how !== "failed" || !["empty", "error", "interrupted"].includes(exit.reason))) ||
        (exit.owner_session !== undefined && !validOwnerSession(exit.owner_session))) {
      return undefined;
    }
    return exit;
  } catch {
    return undefined;
  }
}

export function readExit(id: string): Exit | undefined {
  resetCaches(stateDir());
  const path = join(agentDir(id), "exit.json");
  let st: Stats;
  try {
    st = statSync(path);
  } catch {
    exitCache.delete(id);
    return undefined;
  }
  const sig = signature(st);
  const hit = exitCache.get(id);
  if (hit !== undefined && hit.sig === sig) return hit.exit;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    exitCache.delete(id);
    return undefined;
  }
  const exit = parseExit(raw);
  if (exit === undefined) {
    exitCache.delete(id);
    try {
      return parseExit(readFileSync(join(agentDir(id), VANISHED_EXIT), "utf8"));
    } catch {
      return undefined;
    }
  }
  exitCache.set(id, { sig, exit });
  return exit;
}

export function isDelivered(id: string): boolean {
  return existsSync(join(agentDir(id), "delivered"));
}

export function markDelivered(id: string): void {
  atomicWrite(join(agentDir(id), "delivered"), "");
}

/**
 * Every agent on disk, sorted by id. Metas are re-read only when their file
 * changed since the last list; a missing or half-written meta.json is skipped
 * (and dropped from the cache) without hiding the other agents.
 */
export function listAgents(): Meta[] {
  const dir = stateDir();
  resetCaches(dir);
  if (!existsSync(dir)) {
    metaCache.clear();
    return [];
  }
  const metas: Meta[] = [];
  const seen = new Set<string>();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    seen.add(e.name);
    const path = join(dir, e.name, "meta.json");
    let st: Stats;
    try {
      st = statSync(path);
    } catch {
      metaCache.delete(e.name); // no meta.json (or unreadable)
      continue;
    }
    const sig = signature(st);
    const hit = metaCache.get(e.name);
    if (hit !== undefined && hit.sig === sig) {
      metas.push(hit.meta);
      continue;
    }
    try {
      const meta = JSON.parse(readFileSync(path, "utf8")) as Meta;
      metaCache.set(e.name, { sig, meta });
      metas.push(meta);
    } catch {
      metaCache.delete(e.name);
    }
  }
  // Folders are deleted by retention: forget their metas so the cache cannot
  // outlive them.
  for (const id of metaCache.keys()) if (!seen.has(id)) metaCache.delete(id);
  return metas.sort((a, b) => a.id.localeCompare(b.id));
}

export function owned(all: Meta[], session: string): Meta[] {
  return all.filter((m) => m.owner_session === session);
}

/**
 * Agents this session could adopt: not ours, whose owner process is dead, and
 * that are still running (no exit.json) or whose exit was never delivered.
 * A handed-off agent whose owner is still alive stays that owner's business.
 */
export function orphans(all: Meta[], session: string, alive: (pid: number) => boolean): Meta[] {
  return all.filter((m) => {
    if (m.owner_session === session) return false;
    // Finished and delivered: nothing left to adopt. This is the common case
    // in a long history, and the liveness probe below is the expensive part.
    if (isDelivered(m.id) && readExit(m.id) !== undefined) return false;
    if (m.handoff_from !== undefined && alive(m.owner_pid)) return false;
    return !alive(m.owner_pid);
  });
}

/** Days a finished, delivered agent's folder stays on disk unless settings say otherwise. */
export const DEFAULT_RETENTION_DAYS = 7;

/**
 * Delete finished, delivered agents whose folder was last written more than
 * `days` days ago; returns the ids removed. Running and undelivered agents are
 * never touched: an orphan has to survive for its owner or a new session to
 * adopt it. The delivered marker is written last, so the folder's mtime is the
 * delivery time. `days <= 0` disables pruning.
 */
export function pruneAgents(now: Date, days: number): string[] {
  const dir = stateDir();
  if (!(days > 0) || !existsSync(dir)) return [];
  const cutoff = now.getTime() - days * 86_400_000;
  const removed: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const folder = join(dir, e.name);
    try {
      if (!existsSync(join(folder, "exit.json")) || !isDelivered(e.name)) continue;
      if (statSync(folder).mtimeMs >= cutoff) continue;
      rmSync(folder, { recursive: true, force: true });
      metaCache.delete(e.name);
      exitCache.delete(e.name);
      removed.push(e.name);
    } catch {
      // A folder that cannot be inspected or removed stays for the next attempt.
    }
  }
  return removed;
}

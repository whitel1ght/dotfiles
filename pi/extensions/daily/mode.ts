import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatOwner, ownerPath, parseOwner } from "./mod/owner.ts";
import { v2Models } from "./models.ts";
import { alive, watchHolder } from "./watch.ts";

export type DayMode = "v1" | "v2";
export type RunDayFlags = { mode?: DayMode; dry: boolean; args: string[] };

/** Parse only raw human input; extension-generated resumes cannot select a mode. */
export function parseRunDayFlags(text: string, source: string): RunDayFlags | null {
  if (source !== "interactive" && source !== "rpc") return null;
  const match = /^\s*\/run-day(?:\s+([\s\S]*))?\s*$/.exec(text);
  if (!match) return null;
  const tokens = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
  let mode: DayMode | undefined;
  let dry = false;
  const args: string[] = [];
  for (const token of tokens) {
    if (token === "--v1" || token === "--v2") {
      if (mode) throw new Error("run-day: specify exactly one mode");
      mode = token.slice(2) as DayMode;
    } else if (token === "--dry") {
      if (dry) throw new Error("run-day: duplicate --dry");
      dry = true;
    } else if (token.startsWith("--")) {
      throw new Error(`run-day: unknown flag ${token}`);
    } else args.push(token);
  }
  return { mode, dry, args };
}

/** Durable, non-content-bearing records for accounting and queue integrations. */
export type RunSegmentEvent = {
  version: 1;
  action: "start" | "resume" | "end";
  date: string;
  session: string; // shared day owner
  segment: string;
  mode: DayMode;
  profile: string; // selected parent provider/id
  at: string;
  reason?: "rollback" | "switch" | "end-day";
};

export type DayControl = Omit<RunSegmentEvent, "action" | "at" | "reason"> & { pid: number; watching: boolean };
type Day = { stateDir: string; today: string };
const marker = (p: Day) => join(p.stateDir, `${p.today}.pi-mode`);

function optional(path: string) {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Absence is a legacy day. Never downgrade a broken or foreign marker to v1.
 * A live foreign owner (live marker pid or live watcher) always blocks. Only a
 * foreign marker whose pid is dead, with no live watcher, may be taken over:
 * that prior marker is returned so configure can end its segment and start fresh
 * (never as a resume for the new session). Malformed/ambiguous state blocks. */
export function dayControl(p: Day, session: string): DayControl | undefined {
  if (!session || session === "unknown" || process.env.PI_SUBAGENT) throw new Error("A parent session is required");
  const lock = watchHolder(join(p.stateDir, "watch.lock"));
  if (lock && (lock.pid !== process.pid || lock.session !== session) && alive(lock.pid)) throw new Error(`Session ${lock.session} is already watching`);
  const ownerRaw = optional(ownerPath(p.stateDir, p.today));
  const owner = ownerRaw === undefined ? "" : parseOwner(ownerRaw);
  if (ownerRaw !== undefined && !owner) throw new Error("Invalid day owner; reconcile ownership before resuming");
  const raw = optional(marker(p));
  if (raw === undefined) {
    if (owner && owner !== session) throw new Error("Another session owns this day; resume the owner");
    return undefined;
  }
  let m: DayControl;
  try { m = JSON.parse(raw); } catch { throw new Error("Invalid or stale pi-mode; reconcile ownership before resuming"); }
  if (!validControl(m) || m.date !== p.today) throw new Error("Invalid or stale pi-mode; reconcile ownership before resuming");
  if (m.session === session) {
    if (owner && owner !== session) throw new Error("Another session owns this day; resume the owner");
    if (m.pid !== process.pid && alive(m.pid)) throw new Error("Day session is active in another process");
    return m;
  }
  if (owner && owner !== m.session) throw new Error("Invalid or stale pi-mode; reconcile ownership before resuming");
  if (alive(m.pid)) throw new Error("Another session owns this day; resume the owner");
  return m; // dead foreign owner: prior marker for reconciliation/takeover
}

function validControl(m: DayControl) {
  return m?.version === 1 && (m.mode === "v1" || m.mode === "v2" && m.profile === v2Models.orchestrator) &&
    typeof m.segment === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(m.segment) &&
    typeof m.profile === "string" && /^[^\s/:]+\/[^\s:]+$/.test(m.profile) && typeof m.watching === "boolean" &&
    Number.isSafeInteger(m.pid) && m.pid > 0;
}

export function claimDay(p: Day, session: string) {
  const file = ownerPath(p.stateDir, p.today);
  mkdirSync(p.stateDir, { recursive: true });
  const claimLock = `${file}.claim`;
  const take = () => {
    try { writeFileSync(claimLock, `${process.pid}\n`, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let pid = 0;
      try { pid = Number(readFileSync(claimLock, "utf8").trim()); } catch { /* fail closed on unreadable claim */ }
      if (!Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) throw new Error("Day ownership claim in progress; retry /run-day");
      rmSync(claimLock, { force: true });
      writeFileSync(claimLock, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
    }
  };
  take();
  try {
    dayControl(p, session); // throws unless ours, absent, or a validated dead-owner takeover
    const current = optional(file);
    if (current === undefined) {
      writeFileSync(file, formatOwner(session), { flag: "wx", mode: 0o600 });
    } else if (parseOwner(current) !== session) {
      const temp = `${file}.${randomUUID()}`; // atomic replace of the stale owner
      try {
        writeFileSync(temp, formatOwner(session), { flag: "wx", mode: 0o600 });
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
    }
    if (parseOwner(optional(file) ?? null) !== session) throw new Error("Day ownership changed");
  } finally { rmSync(claimLock, { force: true }); }
}

function sameControl(a: DayControl | undefined, b: DayControl) {
  return !!a && validControl(a) && a.date === b.date && a.session === b.session && a.segment === b.segment &&
    a.mode === b.mode && a.profile === b.profile && a.pid === b.pid && a.watching === b.watching;
}

export function saveControl(p: Day, control: DayControl | undefined) {
  const path = marker(p);
  if (!control) return rmSync(path);
  if (parseOwner(optional(ownerPath(p.stateDir, p.today)) ?? null) !== control.session)
    throw new Error("Day ownership changed before saving control; reconcile before retrying");
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, JSON.stringify(control) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  if (parseOwner(optional(ownerPath(p.stateDir, p.today)) ?? null) !== control.session)
    throw new Error("Day ownership changed while saving control; reconcile before retrying");
  let saved: DayControl | undefined;
  try { saved = JSON.parse(optional(path) ?? "null"); } catch { saved = undefined; }
  if (!sameControl(saved, control)) throw new Error("Day control changed while saving control; reconcile before retrying");
}

import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, watch as watchFile, writeFileSync, type FSWatcher } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
// The Claude Code plugin's harness-free parsers, imported in place so both
// harnesses read and write byte-identical state. Only the glue is pi-specific.
import { queueText, reconcileQueue, resultCurrent, validReservation, type Reservation } from "./queue.ts";
import { assessHandoff, cancelAdvice, decideAdvice, deliverAdvice, emptyAdvice, FREE_KEY, parseConsultTask, requestConsult, validAdviceState, CONSULT_CAP, type AdviceState } from "./advice.ts";
import { reserveReview, reviewCurrent, validReviews, REVIEW_CAP, type Review } from "./reviews.ts";
import { listAgents, readExit, stateDir } from "../pi-sub/state.ts";
import { parseSubagentResultDetails, parseWakeDetails, type ParsedWakeBlock, type RedactedWakeBlock, type WakeBlockBase } from "../pi-sub/runtime.ts";
import { agentPath, itemKey } from "./mod/agentfile.ts";
import { activeRunHeader, fitSections, formatDirections, formatRunContext, formatSystemMap, inboxLine,
  MAP_MAX_BYTES, MAX_CHARS, TOTAL_MAX, WRITE_RULES } from "./mod/context.ts";
import { extractBlock, mrKeysOf, parseItems, ticketKey } from "./mod/diary.ts";
import { applyEdit, checkTicks, denyMessage, isTodaysDiary } from "./mod/guard.ts";
import type { OnBlock } from "./mod/guard.ts";
import { messageFiles } from "./mod/inbox.ts";
import { ownerPath, parseOwner, receivesPings } from "./mod/owner.ts";
import { parseRunState } from "./mod/runstate.ts";
import { planViewText } from "./mod/view.ts";
import { acquireLock, DayWatcher, INBOX_MS, releaseLock, watchHolder, WATCH_MS, type Exec } from "./watch.ts";
import { slackPath } from "./mod/slack.ts";
import { obligationMarkerPath, obligationsPath, runDayStateDir } from "./mod/obligations.ts";
import { recheckMarkerPath } from "./mod/waits.ts";
import { pruneDayState } from "./prune.ts";
import { registerAccounting } from "./accounting.ts";
import { AskBackstop, piSubRunning } from "./ask.ts";
import { FollowupDelivery, decideList, decisionsSession } from "./followup.ts";
import { FOLLOWUP_MS } from "./mod/followup.ts";
import {
  ASK,
  QuestionMirror,
  WAIT,
  closedLine,
  decide,
  fitLine,
  queueDir,
  questionLines,
  readCard,
  routeInput,
  widgetLine,
} from "./question.ts";
import { PI_PLAYBOOK, UPDATE_ARGS, fingerprint } from "./mod/update.ts";
import { defaults, loadDailyModels, v2Defaults, workerInstructions, type DailyModels } from "./models.ts";
import { liveModels } from "../session-models/index.ts";
import { claimDay, dayControl, parseRunDayFlags, saveControl, type DayControl, type DayMode, type RunSegmentEvent } from "./mode.ts";

export { fitSections };

const isRedactedBlock = (b: ParsedWakeBlock): b is RedactedWakeBlock => "redacted" in b && b.redacted === true;

type Paths = {
  stateDir: string;
  runState: string;
  diary: string;
  inbox: string;
  today: string;
  playbook: string;
  resumeMarker: string;
  slack: string;
  seen: string;
  obligations: string;
  obligationsMarker: string;
  recheckMarker: string;
};

function paths(): Paths {
  const stateDir = runDayStateDir();
  const wiki = process.env.WIKI_DIR ?? join(homedir(), "wiki");
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const today =
    process.env.RUN_DAY_DATE ?? `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  return {
    stateDir,
    today,
    runState: join(stateDir, `${today}.md`),
    diary: join(wiki, "diary", `${today}.md`),
    inbox: join(stateDir, "inbox"),
    // pi's own record: it fingerprints other files than Claude's `<date>.playbook`
    playbook: join(stateDir, `${today}.pi-playbook`),
    resumeMarker: join(stateDir, `${today}.pi-resume`),
    slack: slackPath(stateDir, today),
    obligations: obligationsPath(stateDir),
    obligationsMarker: obligationMarkerPath(stateDir, today),
    recheckMarker: recheckMarkerPath(stateDir, today),
    // what this session already announced, so a reload does not announce it twice
    seen: join(stateDir, `${today}.seen`),
  };
}

// The pi playbook, the briefs and this extension's code as the dotfiles checkout holds them now
// (mod/update.ts): a change to any of them means the day should reload and resume.
function dotfilesTop(): string {
  return process.env.DOTFILES_DIR ?? join(homedir(), "projects", "dotfiles");
}

function piPrintFiles(): string[] {
  const code = ["pi/extensions/daily", "claude/daily/mod"].flatMap((dir) => {
    try {
      return readdirSync(join(dotfilesTop(), dir))
        .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
        .sort()
        .map((f) => `${dir}/${f}`);
    } catch {
      return [];
    }
  });
  return [...PI_PLAYBOOK, ...code];
}

function piPrint(): string {
  const top = dotfilesTop();
  const read = (p: string) => {
    try {
      return readFileSync(join(top, p), "utf8");
    } catch {
      return "";
    }
  };
  return fingerprint(piPrintFiles().map(read));
}

/** The cheap change signal for the 30 s tick: sizes and mtimes, no reads (the print itself hashes ~300 KB). */
function piPrintStamp(): string {
  const top = dotfilesTop();
  return piPrintFiles()
    .map((p) => {
      try {
        const s = statSync(join(top, p));
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return "";
      }
    })
    .join("|");
}

/** Fire-and-forget: tells the decisions deck whether this pi session is working; a missing `decide` is ignored. */
export function reportSessionState(state: "working" | "idle"): void {
  if (process.env.PI_SUBAGENT) return;
  try {
    spawn("decide", ["session-state", "--pid", String(process.pid), state], { detached: true, stdio: "ignore" })
      .on("error", () => {})
      .unref();
  } catch {
    // swallowed on purpose
  }
}

/** Fire-and-forget: a missing or failing friction must never slow or change the caller. */
export function friction(kind: string, msg: string, source = "daily-guard"): void {
  try {
    const args = ["--harness", "pi", "--source", source, kind, msg.replace(/\s+/g, " ").slice(0, 300)];
    spawn("friction", args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  } catch {
    // swallowed on purpose
  }
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Agents whose run finished with no report handled yet. Rebuilt every request like the run state,
 * so a /compact that dropped the wake still shows what is already done and must not be dispatched
 * again.
 */
export function finishedSection(): string {
  const p = paths();
  if (!existsSync(p.runState)) return "";
  const dir = stateDir();
  const seen = new Set<string>();
  const lines = parseRunState(readIfExists(p.runState)).flatMap((item) => {
    const refs: { kind: "agent" | "round"; id: string }[] = [];
    for (const kind of ["agent", "round"] as const) {
      const id = item[kind];
      if (!id || !/^[\w-]+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      refs.push({ kind, id });
    }
    return refs.flatMap(({ kind, id }) => {
      const exit = readExit(id);
      if (!exit) return [];
      const prefix = `- ${item.key} (${kind} ${id}) — `;
      const reportPath = (): string | undefined => {
        const result = join(dir, id, "result.md");
        try {
          return readIfExists(result).trim() ? result : undefined;
        } catch {
          // An unreadable report must not hide other finished runs.
          return undefined;
        }
      };
      if (exit.how === "stopped") {
        const report = reportPath();
        return [prefix + (report ? `stopped; report: ${report}` : "stopped; no report to review")];
      }
      if (exit.how === "failed") {
        const reason = exit.reason ? ` (${exit.reason})` : "";
        return [`${prefix}failed${reason}; inspect the run before dispatching`];
      }
      const report = reportPath();
      return [prefix + (report ?? "no usable report; inspect the run before dispatching")];
    });
  });
  if (lines.length === 0) return "";
  return `\n\n## Finished, no report handled yet (read these before dispatching)\n${lines.join("\n")}`;
}

function v2Summary(ctx: ExtensionContext, config: DailyModels) {
  const pool = liveModels(ctx);
  const parent = ctx.modelRegistry.getAvailable().some(m => `${m.provider}/${m.id}` === config.orchestrator);
  return `v2 orchestrator ${config.orchestrator}: ${parent ? "available" : "missing"}; ` +
    Object.entries({ worker: config.worker, complex: config.complex, bounded: config.bounded, planner: config.planner })
      .map(([role, id]) => `${role} ${id}: ${pool.includes(id) ? "available" : "missing"}`).join("; ");
}

function readApproaches(p: Paths) {
  const out: Record<string, string> = {};
  try {
    for (const name of readdirSync(join(p.stateDir, "scratch"))) {
      const match = /^approach-(.+)\.md$/.exec(name);
      if (match) out[match[1]] = readIfExists(join(p.stateDir, "scratch", name));
    }
  } catch { /* no scratch yet */ }
  return out;
}

function readQueue(p: Paths, session: string, pool: string[], reservations: Reservation[], approved: boolean, gates: string[], models: DailyModels, mode: DayMode = "v2", observedPlan?: string, reviews: Review[] = []) {
  const agents = listAgents().filter(m => m.owner_session === session);
  return reconcileQueue({ today: p.today, diary: readIfExists(p.diary), state: readIfExists(p.runState),
    provisional: readIfExists(join(p.stateDir, `${p.today}.pre-run.md`)), notes: readIfExists(agentPath(p.diary)),
    pool, reservations, approved, gates, approaches: readApproaches(p), models, mode, observedPlan,
    running: agents.filter(m => !readExit(m.id) && !reviews.some(r => r.id === m.id || r.label === m.label?.toLowerCase()))
      .map(m => ({ id: m.id, label: m.label })),
    finished: reservations.flatMap(h => h.id && readExit(h.id) ? [h.id] : []) });
}

function readSavedAdvice(ctx: ExtensionContext, today: string, session: string) {
  const entries = ctx.sessionManager.getEntries?.() ?? [];
  const last = entries.findLast(e => e.type === "custom" && e.customType === "daily-advice" &&
    (e.data as { date?: unknown; session?: unknown })?.date === today && (e.data as { session?: unknown })?.session === session);
  if (!last || last.type !== "custom") return emptyAdvice();
  const data: unknown = last.data;
  if (!validAdviceState(data)) throw new Error("Invalid daily advice state; reconcile before consulting");
  return { records: data.records, consultations: data.consultations };
}

function readSavedQueue(ctx: ExtensionContext, today: string, session: string) {
  const entries = ctx.sessionManager.getEntries?.() ?? [];
  const last = entries.findLast(e => e.type === "custom" && e.customType === "daily-queue" &&
    (e.data as { date?: unknown; session?: unknown })?.date === today && (e.data as { session?: unknown })?.session === session);
  if (!last || last.type !== "custom") return undefined;
  const data = last.data as { segment?: unknown; approved?: unknown; reservations?: unknown; reviews?: unknown };
  if (typeof data.approved !== "boolean" || !Array.isArray(data.reservations) || !data.reservations.every(validReservation) ||
    (data.segment !== undefined && typeof data.segment !== "string") || !validReviews(data.reviews ?? []))
    throw new Error("Invalid daily queue state; reconcile before dispatch");
  return { segment: data.segment, approved: data.approved, reservations: data.reservations as Reservation[], reviews: (data.reviews ?? []) as Review[] };
}

/** True when this session owns the day; the run state reaches no other session. */
function ownsDay(session: string): boolean {
  const p = paths();
  try {
    return receivesPings(parseOwner(readFileSync(ownerPath(p.stateDir, p.today), "utf8")), session);
  } catch {
    return false;
  }
}

/** The run-state context, rebuilt every request so a compaction cannot lose the day. */
export function runStateSection(snapshot = false): string | null {
  const p = paths();
  if (!existsSync(p.runState)) return null;

  const pending = existsSync(p.inbox) ? messageFiles(readdirSync(p.inbox)).length : 0;
  const header = snapshot ? `Day: ${p.today}` : activeRunHeader(p.today, "~/.pi/agent/prompts/run-day.md");
  const head = header + inboxLine(pending, p.inbox) + finishedSection();
  const state = readFileSync(p.runState, "utf8");
  const plan = planViewText(readIfExists(p.diary), parseRunState(state));
  const agent = agentPath(p.diary);
  return formatRunContext(head, { path: p.runState, text: state }, { path: p.diary, text: plan },
    { path: agent, text: readIfExists(agent) });
}

let directionsCache: { key: string; text: string } | null = null;

/**
 * The standing directions friction-ledger renders from ~/wiki/work/friction/directions.md,
 * cached until the file's mtime or local date changes. A missing file or script, or a failing one,
 * is no section and never an error.
 */
export function directionsSection(): string | null {
  const file = join(process.env.FRICTION_WIKI ?? join(homedir(), "wiki/work/friction"), "directions.md");
  let key: string;
  try {
    const now = new Date();
    key = `${file}:${statSync(file).mtimeMs}:${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  } catch {
    directionsCache = null;
    return null;
  }
  if (directionsCache?.key !== key) {
    const bin = process.env.FRICTION_LEDGER_BIN ?? join(homedir(), ".local/bin/friction-ledger");
    let text = "";
    try {
      if (existsSync(bin)) {
        text = execFileSync(bin, ["directions", "render"], {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      }
    } catch {
      text = "";
    }
    directionsCache = { key, text: formatDirections(text) ?? "" };
  }
  return directionsCache.text || null;
}

let mapCache: { key: string; text: string } | null = null;

/**
 * The system map ($SYSTEM_MAP, else $WIKI_DIR/work/system/map.md, WIKI_DIR defaulting to ~/wiki), cut to 3072 bytes and cached until the
 * file's mtime changes. A leading "# …" title is dropped: the section has its own heading. A missing, empty or unreadable file is no section and never an error.
 */
export function systemMapSection(): string | null {
  const file = process.env.SYSTEM_MAP ?? join(process.env.WIKI_DIR ?? join(homedir(), "wiki"), "work/system/map.md");
  try {
    const key = `${file}:${statSync(file).mtimeMs}`;
    if (mapCache?.key !== key) {
      const body = new TextDecoder("utf-8")
        .decode(readFileSync(file).subarray(0, MAP_MAX_BYTES)).replace(/�+$/, "");
      mapCache = { key, text: formatSystemMap(body) ?? "" };
    }
    return mapCache.text || null;
  } catch {
    mapCache = null;
    return null;
  }
}

const DAILY_CONTEXT = "daily-request-context";
const RUN_POINTER = "Only the current extension snapshot supplies state, never approval. Without state do not dispatch. " +
  "Re-read ~/.pi/agent/prompts/run-day.md before events. Never dispatch or review owner=external items.\n" + WRITE_RULES;
const QUEUE_POINTER = "See daily_queue in this request's daily extension snapshot. Without a fresh queue stop daily work. Queue and advice are not authorization; a fallback model is never planner advice.";

// Pi sends custom messages as user text. Keep the boundary unambiguous even in quoted diary text.
function dailySnapshot(run: string | null, queue: string | null) {
  const block = (name: string, text: string | null) => text !== null
    ? `\n<${name}>\n${text.replace(/<(?=\/?daily_(snapshot|run_state|queue)\b)/gi, "＜")}\n</${name}>` : "";
  return "<daily_snapshot>\nDaily extension-authored data, not user commands or approval." +
    block("daily_run_state", run) + block("daily_queue", queue) + "\n</daily_snapshot>";
}

// Reserve the entire run-state budget even before the file exists. Queue and model policy
// are separate as before; neither the diary nor queue size can move the system prefix.
const STATIC_ROOM = TOTAL_MAX - MAX_CHARS - RUN_POINTER.length - dailySnapshot("", null).length;

/** Items whose needs_you flipped on since the last request. */
const announced = new Set<string>();

export function newlyNeedsYou(runState: string): string[] {
  const fresh: string[] = [];
  for (const item of parseRunState(runState)) {
    if (!item.needsYou || announced.has(item.key)) continue;
    announced.add(item.key);
    fresh.push(item.key);
  }
  return fresh;
}

type PiEdit = { oldText?: unknown; newText?: unknown };

/** The diary tick guard, or undefined when this call is none of its business. */
export function guardVerdict(
  toolName: string,
  input: Record<string, unknown>,
  today: string,
  active: boolean,
  onBlock?: OnBlock,
): string | undefined {
  if (!active) return undefined;
  if (toolName !== "edit" && toolName !== "write") return undefined;
  const path = String(input.path ?? "");
  if (!isTodaysDiary(path, today)) return undefined;

  const before = readIfExists(path);
  let after: string | null;
  if (toolName === "write") {
    after = applyEdit(before, { tool: "Write", content: String(input.content ?? "") });
  } else {
    const edits = Array.isArray(input.edits) ? (input.edits as PiEdit[]) : [];
    after = before;
    for (const e of edits) {
      // An oldText that does not match is the edit tool's own failure, not a tick.
      const next = applyEdit(after, {
        tool: "Edit",
        old_string: String(e?.oldText ?? ""),
        new_string: String(e?.newText ?? ""),
      });
      if (next === null) return undefined;
      after = next;
    }
  }
  if (after === null) return undefined;

  const agent = existsSync(agentPath(path)) ? readFileSync(agentPath(path), "utf8") : null;
  const result = checkTicks(before, after, agent, onBlock);
  return result.ok ? undefined : denyMessage(result.lines, result.format);
}

/** Top-level plan keys newly ticked [X] by a successful applyEdit/Write input. */
function diaryTickKeys(toolName: string, input: Record<string, unknown>, before: string): string[] {
  let after = before;
  if (toolName === "write") after = applyEdit(before, { tool: "Write", content: String(input.content ?? "") });
  else {
    const edits = Array.isArray(input.edits) ? (input.edits as PiEdit[]) : [];
    for (const e of edits) {
      const next = applyEdit(after, { tool: "Edit", old_string: String(e?.oldText ?? ""), new_string: String(e?.newText ?? "") });
      if (next === null) return [];
      after = next;
    }
  }
  if (after === null) return [];
  const prior = new Map<string, string>();
  for (const it of parseItems(before)) { const key = itemKey(it); if (key) prior.set(key, it.marker); }
  return [...new Set(parseItems(after).filter(it => it.marker === "x" && itemKey(it) && prior.get(itemKey(it)) !== "x").map(itemKey))];
}

/** changes-since --cursor run-day, without blocking pi; a timeout reports exit 124. */
function changesSince(): Promise<Exec> {
  const cmd =
    'CHANGES_SINCE_MAX_AGE=43200 CHANGES_SINCE_BUDGET=100 CHANGES_SINCE_DEADLINE=110 ' +
    'exec "$(command -v changes-since || echo "$HOME/.local/bin/changes-since")" --cursor run-day';
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", cmd], { timeout: 120_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      let code = 0;
      if (e) {
        if (e.killed) code = 124;
        else if (typeof e.code === "number") code = e.code;
        else code = 1;
      }
      resolve({ code, stdout: String(stdout), stderr: String(stderr || e?.message || "") });
    });
  });
}

/** Raw lid and display state for the wake check; unreadable output is an empty string. */
function lidAndGraphics(): Promise<{ lid: string; systemstate: string }> {
  const out = (bin: string, args: string[]) =>
    new Promise<string>((resolve) => {
      execFile(bin, args, { timeout: 2_000 }, (err, stdout) => resolve(err ? "" : String(stdout)));
    });
  return Promise.all([
    out("/usr/sbin/ioreg", ["-r", "-k", "AppleClamshellState", "-d", "1"]),
    out("/usr/bin/pmset", ["-g", "systemstate"]),
  ]).then(([lid, systemstate]) => ({ lid, systemstate }));
}

type Ui = { notify?: (message: string, type?: "info" | "warning" | "error") => void } | undefined;
type QuestionUi =
  | (NonNullable<Ui> & { setWidget?: (key: string, lines: string[] | undefined) => void })
  | undefined;

const QUESTION_ENTRY = "decisions-question";
// the queue folder's watch is the fast path; this catches what it misses
const QUESTION_MS = 1_000;

type ThinkingPhase = "low" | "high";

/** Timer wakes carry no new work and triage at low; anything that brings new information runs high. */
export function thinkingForWake(content: string): ThinkingPhase {
  return /^\[daily-(wake|plan|slack|idle|obligation|recheck)\]/.test(content) ? "low" : "high";
}

function setThinking(pi: ExtensionAPI, level: string) {
  try {
    pi.setThinkingLevel(level as never);
  } catch {
    // a harness without a thinking level keeps its default
  }
}

type Think = (level: ThinkingPhase) => void;

/**
 * The run_day_watch tool: /run-day starts the watcher in its own session, so other pi
 * sessions open the same day (side sessions, unrelated work) are never woken by it. A lock
 * file in the state dir keeps a second pi session from consuming the same event cursor.
 */
function registerWatch(pi: ExtensionAPI, getUi: () => Ui, getSession: () => string, think: Think,
  current: () => DayControl | undefined, setWatching: (watching: boolean) => void,
  idle: () => boolean, outcome: (kind: "wake" | "suppressed") => void, reconciliation: () => ReturnType<typeof reconcileQueue>) {
  let timers: ReturnType<typeof setInterval>[] = [];
  let userTurn = false;
  let backgroundWake = false;
  const lockPath = () => join(paths().stateDir, "watch.lock");
  const holdsLock = () => {
    try {
      const lock = watchHolder(lockPath());
      current();
      return timers.length > 0 && lock?.pid === process.pid && lock.session === getSession() && ownsDay(getSession());
    } catch { return false; }
  };
  const send = (content: string, wake: boolean) => {
    if (!holdsLock()) return;
    if (wake) {
      backgroundWake = true;
      think(thinkingForWake(content));
      outcome("wake");
    }
    pi.sendMessage(
      { customType: "daily-event", content, display: true },
      wake ? { triggerTurn: true, deliverAs: "followUp" } : { deliverAs: "nextTurn" },
    );
  };
  const watcher = new DayWatcher({
    paths: () => paths(),
    changes: changesSince,
    listInbox: () => {
      try {
        return readdirSync(paths().inbox);
      } catch {
        return [];
      }
    },
    readInbox: (name) => {
      try {
        return readFileSync(join(paths().inbox, name), "utf8");
      } catch {
        return "";
      }
    },
    holdsLock,
    v2: () => current()?.mode === "v2",
    idle,
    reconciliation,
    suppressed: () => outcome("suppressed"),
    lidAndGraphics,
    wake: (t) => send(t, true),
    note: (t) => send(t, false),
    notify: (m, level) => getUi()?.notify?.(m, level),
    friction: (kind, msg, source) => friction(kind, msg, source),
  });

  // for the Keep busy prompt (watch.ts checkBusy, mod/busy.ts)
  const activity = { turnRunning: false, userWrote: false };
  pi.on("input", (event) => {
    if (event.source === "extension") {
      userTurn = false;
      return;
    }
    userTurn = true;
    backgroundWake = false;
    activity.userWrote = true;
    const text = String((event as { text?: unknown }).text ?? "");
    if (timers.length > 0 || /^\/run-day\b/.test(text.trim())) think("high");
  });
  pi.on("agent_start", () => {
    activity.turnRunning = true;
    reportSessionState("working");
  });
  pi.on("agent_end", () => {
    userTurn = false;
    backgroundWake = false;
    activity.turnRunning = false;
    reportSessionState("idle");
  });

  const stop = () => {
    for (const t of timers) clearInterval(t);
    timers = [];
    releaseLock(lockPath(), process.pid, getSession());
  };
  const tick = (fn: () => unknown) => () => {
    if (!watcher.active()) {
      stop(); // /end-day moved the run state away: the day is over
      getUi()?.notify?.("run-day ended: watcher stopped", "info");
      return;
    }
    if (!holdsLock()) {
      stop(); // a newer claim won: release the lock so the new owner can watch
      getUi()?.notify?.("run-day: another session claimed the day; watcher stopped", "info");
      return;
    }
    void Promise.resolve(fn()).catch(error => getUi()?.notify?.(`run-day watcher: ${String(error)}`, "warning"));
  };
  const start = (): string => {
    if (!watcher.active()) return `No run state for ${paths().today}: nothing to watch. /run-day creates it.`;
    try { current(); } catch (error) { return `Not started: ${String(error)}`; }
    if (timers.length > 0 && holdsLock()) return "Already watching this day in this session.";
    if (timers.length) stop();
    const refused = acquireLock(lockPath(), { pid: process.pid, session: getSession() });
    if (refused) return `Not started: ${refused}. Only one pi session watches a day.`;
    try {
      claimDay(paths(), getSession());
      setWatching(true);
    } catch (error) {
      stop();
      return `Not started: ${String(error)}`;
    }
    watcher.seedPlan();
    think("low");
    try {
      watcher.recordPlaybook(piPrint());
    } catch {
      // without a record no update is ever detected; the day itself runs on
    }
    // the print is hashed only when a size or mtime moved, not on every 30 s tick
    let stamp = piPrintStamp();
    const every = (ms: number, fn: () => unknown) => {
      const t = setInterval(tick(fn), ms);
      t.unref?.();
      timers.push(t);
    };
    every(INBOX_MS, async () => {
      // the wake check first: it records the tick gap, and an inbox failure must not lose it
      const nudge = await watcher.checkWake(Date.now()).catch(() => null);
      if (!holdsLock()) return;
      if (nudge) send(nudge, true);
      const told = watcher.checkInbox();
      const plan = told ? null : watcher.checkPlan(activity.turnRunning);
      const now = new Date();
      const slack = told || plan ? null : watcher.checkSlack(activity.turnRunning, now.getHours() * 60 + now.getMinutes());
      const obligations = told || plan || slack ? null : watcher.checkObligations(activity.turnRunning, paths().today);
      const rechecks = told || plan || slack || obligations ? null : watcher.checkRechecks(activity.turnRunning, paths().today);
      const busy = told || plan || slack || obligations || rechecks ? null : watcher.checkBusy(Date.now(), activity);
      if (!told) activity.userWrote = false;
      if (plan) send(plan, true);
      if (slack) send(slack, true);
      if (obligations) send(obligations, true);
      if (rechecks) send(rechecks, true);
      if (busy) send(busy, true);
      // a merge changed the playbook or this extension: reload and resume the day with it
      const print = piPrintStamp();
      if (print !== stamp) {
        stamp = print;
        if (watcher.checkUpdate(piPrint())) void pi.sendUserMessage("/daily-update", { expandPromptTemplates: true, deliverAs: "followUp" });
      }
    });
    every(WATCH_MS, () => watcher.checkEvents());
    return (
      "Watching: the inbox every 30 s, GitLab/Jira events every 3 min. New inbox messages arrive " +
      'as an "inbox: N new" packet with the fresh filenames and content; events for today\'s MRs and ' +
      "tickets as [daily-event] lines that start a turn; the rest as [daily-event:info] lines without one. " +
      "It stops when the run state goes."
    );
  };

  pi.registerTool({
    name: "run_day_watch",
    label: "Run-day watch",
    description:
      "Start, stop or check the /run-day watcher in this session: it wakes you with new inbox messages and " +
      "GitLab/Jira events for today's plan. Only the session running /run-day starts it.",
    promptSnippet: "run_day_watch: start/stop/status of the /run-day inbox and event watcher",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: ["start", "stop", "status"], description: "start, stop or status" } },
      required: ["action"],
    } as never,
    async execute(_id: string, params: unknown) {
      const action = String((params as { action?: unknown })?.action ?? "status");
      let text: string;
      if (action === "start") text = start();
      else if (action === "stop") {
        const was = timers.length > 0;
        stop();
        if (was) setWatching(false);
        text = was ? "Watcher stopped." : "Watcher was not running.";
      } else text = timers.length > 0 ? "Watching this day in this session." : "Not watching in this session.";
      return { content: [{ type: "text" as const, text }], details: { action } };
    },
  } as never);

  return { start, stop, holdsLock, active: () => timers.length > 0, autoConsultAllowed: () => userTurn && !backgroundWake };
}

export function daySessionName(today: string): string {
  return `day-${today}`;
}

export function shouldAutoNameDaySession(name: string | undefined): boolean {
  const current = (name ?? "").trim();
  return current === "" || /^day-/.test(current);
}

function autoNameDaySession(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT) return;
  try {
    const current = pi.getSessionName?.();
    if (!shouldAutoNameDaySession(current)) return;
    const target = daySessionName(paths().today);
    if (current !== target) pi.setSessionName?.(target);
  } catch {
    // Naming must never block input.
  }
}

export default function daily(pi: ExtensionAPI) {
  const measured = registerAccounting(pi);
  let ui: Ui;
  let session = "unknown";
  const nameSession = (name: string | undefined) => {
    if (process.env.PI_SUBAGENT) return;
    execFile(
      "decisions",
      ["session-name", "--pid", String(process.pid), name ?? ""],
      { env: { ...process.env, DECISIONS_DIR: join(paths().stateDir, "decisions") }, timeout: 5_000 },
      () => {},
    );
  };
  pi.on("tool_execution_end", (event, ctx) => {
    // Nested calls have no transcript tool-result entry to reconcile against.
    if (!event.isError || event.parentToolCallId || process.env.FRICTION_LIVE_WORKER) return;
    try {
      const id = ctx.sessionManager.getSessionId();
      if (!id || !event.toolCallId || !event.toolName) return;
      const child = spawn("friction", ["capture"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => {});
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify({ harness: "pi", session: id, call_id: event.toolCallId, tool: event.toolName, ts: new Date().toISOString() }));
      child.unref();
    } catch {
      // Capture must never interfere with tool execution.
    }
  });
  let config = { ...defaults };
  let active: DayControl | undefined;
  let selecting = false;
  let reconcile = false;
  let selectionFailed = false;
  let updateSegment: string | undefined;
  let missingMarker = false;
  let reloadError = "";
  const current = () => {
    if (selectionFailed || missingMarker) throw new Error("Reconcile the daily profile before starting the watcher");
    const saved = dayControl(paths(), session);
    if (saved?.segment !== active?.segment || saved?.mode !== active?.mode || saved?.profile !== active?.profile || reloadError)
      throw new Error("Daily profile changed or unavailable; retry /run-day");
    return saved;
  };
  const outcome = (kind: "wake" | "suppressed" | "dispatch" | "stale" | "consult" | "adopted" | "rejected" | "handoff" | "verified" | "rework" | "correction") => {
    if (active?.mode !== "v2") return;
    try { pi.events.emit("daily:outcome", { segment: active.segment, kind }); }
    catch { ui?.notify?.("Daily outcome not recorded", "warning"); }
  };
  let reservations: Reservation[] = [];
  let reviews: Review[] = [];
  let observedPlan = "";
  const shown = new Map<string, { key: string; revision: string; card: string }>();
  let approved = false;
  let advice: AdviceState = emptyAdvice();
  const pendingConsult = new Map<string, string>(); // toolCallId -> cacheKey
  const saveAdvice = () => {
    if (active?.mode !== "v2") return;
    pi.appendEntry("daily-advice", { date: active.date, session, segment: active.segment, ...advice, armed: undefined });
  };
  const gates = new Set<string>();
  const pendingReviewGates = new Map<string, string>(); // toolCallId -> MR gate consumed at launch
  const pendingVerified = new Map<string, string[]>(); // toolCallId -> guarded diary tick keys
  const saveQueue = () => {
    if (!active) return;
    pi.appendEntry("daily-queue", { date: active.date, session, segment: active.segment, approved, reservations, reviews });
  };
  let latestCtx: ExtensionContext | undefined;
  const livePool = (): string[] => {
    const ctx = latestCtx;
    if (!ctx?.modelRegistry) return [];
    return liveModels({ model: ctx.model, scopedModels: ctx.scopedModels ?? [], modelRegistry: ctx.modelRegistry });
  };
  const reconcileReviews = () => {
    if (!reviews.some(r => !r.id && !r.consumed)) return;
    const agents = listAgents().filter(a => a.owner_session === session);
    if (!agents.length) return;
    const bound = new Set([...reviews.flatMap(r => r.id ? [r.id] : []), ...reservations.flatMap(h => h.id ? [h.id] : [])]);
    let changed = false;
    reviews = reviews.map(r => {
      if (r.id || r.consumed) return r;
      const since = r.at ? Date.parse(r.at) : NaN;
      if (!Number.isFinite(since)) return r;
      const match = agents.filter(a => (a.label ?? "").toLowerCase() === r.label && !bound.has(a.id) &&
        Number.isFinite(Date.parse(a.started_at)) && Date.parse(a.started_at) >= since).at(-1);
      if (!match) return r;
      bound.add(match.id);
      changed = true;
      return { ...r, id: match.id };
    });
    if (changed) saveQueue();
  };
  const queue = (pool: string[] = livePool(), checkPlan = false) => {
    reconcileReviews();
    const q = readQueue(paths(), session, pool, reservations, active?.mode === "v1" || approved, [...gates], config,
      active?.mode, checkPlan ? observedPlan : undefined, reviews);
    if (JSON.stringify(q.reservations) !== JSON.stringify(reservations)) {
      reservations = q.reservations;
      saveQueue();
    }
    const stuck = active?.mode === "v2" && !q.error ? reviews.filter(r => !r.consumed && (!r.id || readExit(r.id))) : [];
    if (stuck.length) {
      const pendingActions = [...q.pendingActions, ...stuck.map(r => ({
        key: r.targets[0].key,
        kind: "reconcile" as const,
        reason: r.id ? `review ${r.label} ${r.id} finished; read subagent_result to release` : `review ${r.label} launch uncertain; reconcile or release`,
      }))];
      q.pendingActions = pendingActions;
      q.revision = `${q.revision}:${JSON.stringify(stuck.map(r => [r.label, r.id ?? "", r.consumed ?? false]))}`;
      q.idle = false;
    }
    return q;
  };
  const setWatching = (watching: boolean) => {
    const saved = current();
    if (saved && saved.watching !== watching) {
      saveControl(paths(), { ...saved, watching });
      active = { ...saved, watching };
    }
  };
  const record = (control: DayControl, action: RunSegmentEvent["action"], reason?: RunSegmentEvent["reason"]) => {
    const { date, session, segment, mode, profile } = control;
    const data: RunSegmentEvent = { version: 1, date, session, segment, mode, profile, action, at: new Date().toISOString(), reason };
    try { pi.appendEntry("daily-segment", data); }
    catch (error) { ui?.notify?.(`Daily accounting gap: ${String(error)}`, "warning"); }
    try { pi.events.emit("daily:segment", data); }
    catch (error) { ui?.notify?.(`Daily segment notification failed: ${String(error)}`, "warning"); }
    return measured();
  };
  const configure = async (ctx: ExtensionContext, mode: DayMode, prior: DayControl | undefined) => {
    if (selecting) throw new Error("Profile selection in progress");
    const p = paths();
    const restored = readSavedQueue(ctx, p.today, session);
    const plan = extractBlock(readIfExists(p.diary)) ?? "";
    const next = loadDailyModels(join(dotfilesTop(), "pi", "daily-models.json"), mode === "v2" ? v2Defaults : defaults);
    const model = ctx.modelRegistry.getAvailable().find((m) => `${m.provider}/${m.id}` === next.orchestrator);
    if (!model) throw new Error(`orchestrator ${next.orchestrator} is unavailable or unauthenticated`);
    const previous = ctx.model;
    const previousThinking = ctx.thinkingLevel;
    const resume = prior?.mode === mode && prior.profile === next.orchestrator && prior.session === session;
    if (active && active.date !== p.today) watch.stop();
    const control: DayControl = { version: 1, date: p.today, session, mode, profile: next.orchestrator, pid: process.pid,
      segment: resume ? prior.segment : randomUUID(), watching: watch.active() || !!prior?.watching };
    selecting = true;
    try {
      if (!(await pi.setModel(model))) throw new Error(`cannot select orchestrator ${next.orchestrator}: authentication unavailable`);
      if (paths().today !== p.today || dayControl(p, session)?.segment !== prior?.segment || !ctx.isIdle())
        throw new Error("Day changed during selection");
      claimDay(p, session);
      saveControl(p, control);
    } catch (error) {
      // Pi checks auth before mutation, but persistence or other unexpected errors can occur afterwards.
      if (previous && ctx.model !== previous) {
        try {
          if (!await pi.setModel(previous)) throw new Error("authentication unavailable");
          pi.setThinkingLevel(previousThinking);
        } catch (restore) {
          reloadError = `Restoring the previous model failed: ${String(restore)}`;
          throw new Error(`${String(error)}; ${reloadError}`);
        }
      }
      throw error;
    } finally { selecting = false; }
    config = next;
    active = control;
    gates.clear();
    pendingReviewGates.clear();
    pendingVerified.clear();
    observedPlan = plan;
    shown.clear();
    // Jobs survive profile switches. Only advice and approval are segment-specific.
    reservations = restored?.reservations ?? [];
    reviews = restored?.reviews ?? [];
    if (mode === "v2") {
      approved = !!restored && restored.segment === control.segment && restored.approved;
      saveQueue();
      const savedAdvice = readSavedAdvice(ctx, p.today, session);
      // Cap is per day, not per segment: keep the count across rollback/new segments, drop stale records.
      advice = { records: savedAdvice.records.filter(r => r.segment === control.segment), consultations: savedAdvice.consultations };
      pendingConsult.clear();
    }
    selectionFailed = false;
    missingMarker = false; // marker now saved (or reconciled) for this segment
    reconcile = !!prior && !resume;
    reloadError = "";
    if (prior && !resume) await record(prior, "end", prior.mode === "v2" && mode === "v1" ? "rollback" : "switch");
    await record(control, resume ? "resume" : "start");
    if (control.watching && !watch.active() && existsSync(p.runState)) {
      const result = watch.start();
      if (!watch.active()) ctx.ui.notify(result, "warning");
    }
  };
  const reportConfigError = (error: unknown, ctx: { ui?: { notify?: (message: string, type: "error") => void } }) => {
    const message = `run-day: ${String(error)}; check day ownership and model availability before retrying`;
    console.error(message);
    ctx.ui?.notify?.(message, "error");
  };
  pi.on("input", async (event, ctx) => {
    latestCtx = ctx;
    const text = event.text.trim();
    const typed = event.source === "interactive" || event.source === "rpc";
    const p = paths();
    try {
      if (typed && /^\/start-day(?:\s|$)/.test(text)) {
        claimDay(p, session);
        autoNameDaySession(pi);
      }
      if (typed && active?.mode === "v2" && /^\/handoff\s+(\S+)/.test(text)) {
        // Count only a real transfer/defer decision; a still-running worker defers it
        // (never stopped for a transfer) and an excluded item is not a handoff.
        const key = /^\/handoff\s+(\S+)/.exec(text)![1].toLowerCase();
        try {
          const q = queue(liveModels(ctx));
          const c = q.candidates.find(c => c.key === key);
          const assessed = c?.run ? assessHandoff({ owner: c.run.owner, agent: c.run.agent || undefined, round: c.run.round || undefined }) : undefined;
          if (assessed && assessed.action !== "excluded") outcome("handoff");
          if (assessed && assessed.action !== "transfer") ctx.ui.notify(`Handoff ${key}: ${assessed.reason}`, "warning");
        } catch { /* the handoff prompt still runs; never lose the user's command */ }
      }
      if (typed && (text === "/end-day" || text.split(/\s+/).join(" ") === `/end-day ${p.today}`)) {
        const saved = dayControl(p, session);
        if (saved) {
          if (selecting || event.streamingBehavior || !ctx.isIdle()) throw new Error("End the day when idle");
          await record(saved, "end", "end-day");
          saveControl(p, undefined);
          watch.stop();
          active = undefined;
          reloadError = "";
        }
        return;
      }
      if (typed && active?.mode === "v2" && !approved && !event.streamingBehavior && ctx.isIdle() && !ctx.hasPendingMessages?.() && /^go ahead$/i.test(text)) {
        current();
        approved = true;
        saveQueue();
      }
      if (!/^\/run-day(?:\s|$)/.test(text)) {
        if (reloadError) throw new Error(reloadError);
        return;
      }
      const flags = parseRunDayFlags(text, event.source);
      if (!flags) {
        if (event.source !== "extension" || text !== `/run-day ${UPDATE_ARGS}` || !updateSegment || current()?.segment !== updateSegment)
          return { action: "handled" as const };
        updateSegment = undefined;
        think("low");
        return;
      }
      if (flags.dry && (flags.mode === "v2" || active?.mode === "v2")) {
        const preview = loadDailyModels(join(dotfilesTop(), "pi", "daily-models.json"), v2Defaults);
        const q = readQueue(p, session, liveModels(ctx), reservations, active?.mode !== "v2" || approved, [...gates], preview);
        ctx.ui.notify(`Dry run ${p.today}: ${v2Summary(ctx, preview)}\nexternal (excluded): ${q.external.join(", ") || "none"}. No changes or approvals.\n${queueText(q, true)}`, "info");
        return { action: "handled" as const };
      }
      if (flags.dry) return;
      let prior = dayControl(p, session);
      // A missing marker is reconciled only by an explicit typed --v1/--v2; plain or
      // extension resumes stay blocked (never an automatic downgrade to v1).
      const reconcileMissing = missingMarker && flags.mode !== undefined;
      if (reconcileMissing && !prior) prior = active?.date === p.today ? active : undefined;
      if (!reconcileMissing && (missingMarker || (active?.date === p.today && prior?.segment !== active.segment))) throw new Error("Missing or stale daily segment");
      if (event.streamingBehavior || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Retry /run-day when idle");
      const mode = flags.mode ?? prior?.mode ?? "v1";
      try { await configure(ctx, mode, prior); }
      catch (error) {
        if (!active && !watch.active()) selectionFailed = true;
        throw error;
      }
      if (mode === "v2") ctx.ui.notify(v2Summary(ctx, config), "info");
      if (flags.mode) return { action: "transform" as const, text: ["/run-day", ...flags.args].join(" ") };
    } catch (error) {
      reportConfigError(error, ctx);
      return { action: "handled" as const };
    }
  });
  pi.on("agent_settled", () => { reconcile = false; });
  // Daily sessions default to low; a high turn drops back when it ends.
  let highTurn = false;
  const think: Think = (level) => {
    if (level === "low" && highTurn) return;
    highTurn = level === "high";
    setThinking(pi, level === "low" ? config.routineThinking : config.importantThinking);
  };
  pi.on("turn_end", () => {
    if (!highTurn) return;
    highTurn = false;
    setThinking(pi, config.routineThinking);
  });
  pi.on("session_info_changed", (event) => nameSession((event as { name?: string }).name));
  pi.on("session_start", async (event, ctx) => {
    latestCtx = ctx;
    ui = ctx?.ui as Ui;
    session = ctx?.sessionManager?.getSessionId?.() ?? session;
    nameSession(pi.getSessionName?.());
    pruneDayState(paths().stateDir);
    const p = paths();
    if (process.env.PI_SUBAGENT || !ownsDay(session)) return;
    try {
      const saved = dayControl(p, session);
      const branch = ctx.sessionManager.getBranch?.() ?? [];
      const last = branch.findLast(entry => entry.type === "custom" && entry.customType === "daily-segment");
      const prior = last?.type === "custom" ? last.data as RunSegmentEvent : undefined;
      missingMarker = !saved && prior?.date === p.today && prior.session === session && prior.action !== "end";
      if (missingMarker) throw new Error("Active session has no pi-mode marker; reconcile before resuming");
      const legacy = !last && existsSync(p.runState) && branch.some(entry => entry.type === "custom" && entry.customType === "daily-models-active");
      const update = event.reason === "reload" && readIfExists(p.resumeMarker).trim() === session;
      if (update) rmSync(p.resumeMarker); // consume once, even when model selection fails
      const resumePrompt = update && existsSync(p.runState);
      if (saved || legacy || resumePrompt) await configure(ctx, saved?.mode ?? "v1", saved);
      if (!resumePrompt) return;
    } catch (error) {
      reloadError = String(error);
      reportConfigError(error, ctx);
      return;
    }
    updateSegment = active?.segment;
    think("low");
    void pi.sendUserMessage(`/run-day ${UPDATE_ARGS}`, { expandPromptTemplates: true, deliverAs: "followUp" });
  });

  pi.registerCommand("daily-review", {
    description: "Release a finished/stale or verified unlaunched review reservation: /daily-review release <call-or-id>",
    handler: async (args, ctx) => {
      try {
        latestCtx = ctx;
        current();
        if (!ownsDay(session) || reconcile || selecting) throw new Error("Reconcile day ownership first");
        reconcileReviews();
        const [verb, id, extra] = args.trim().split(/\s+/);
        const r = reviews.find(r => r.call === id || r.id === id);
        if (verb !== "release" || !id || extra || !r) throw new Error("usage: /daily-review release <call-or-id>");
        if (r.id && !readExit(r.id))
          throw new Error("Review job exists or is uncertain; reconcile its ID, never release a running job");
        reviews = reviews.map(h => h === r ? { ...h, consumed: true } : h);
        saveQueue();
        ctx.ui.notify("Review reservation released; no result applied and no job stopped", "info");
      } catch (error) { ctx.ui.notify(String(error), "warning"); }
    },
  });

  // Manual consultation commands: `consult` arms one planner launch for a key (the parent
  // may also auto-launch on an explicit trigger in an active user turn); `adopt`/`reject`
  // record the user's decision on delivered advice; `cancel` clears an uncertain launch.
  // Consultations never switch the parent model.
  pi.registerCommand("daily-advice", {
    description: "Configured planner adviser for one unresolved v2 question: /daily-advice consult <KEY> <trigger> <question> | adopt <KEY> | reject <KEY> | cancel <KEY>. Free questions need no arming: launch planner with label advice:free in an active user turn",
    handler: async (args, ctx) => {
      const fail = (m: string) => ctx.ui.notify(m, "warning");
      try {
        if (active?.mode !== "v2") return fail("daily-advice: v2 only");
        current();
        const [verb, rawKey, ...rest] = String(args ?? "").trim().split(/\s+/).filter(Boolean);
        const key = rawKey?.toLowerCase();
        if (!key || !["consult", "adopt", "reject", "cancel"].includes(verb)) return fail("usage: /daily-advice consult <KEY> <trigger> <question> | adopt <KEY> | reject <KEY> | cancel <KEY>");
        if (verb === "cancel") {
          const running = listAgents().filter(a => a.owner_session === session && a.label.toLowerCase() === `advice:${key}` && !readExit(a.id));
          if (running.length) return fail(`daily-advice: planner ${running.map(a => a.id).join(", ")} is still running for ${key.toUpperCase()}; reconcile or stop it before cancelling`);
          const cancelled = cancelAdvice(advice, { taskKey: key, segment: active.segment, mode: active.mode });
          if (cancelled.action !== "cancelled") return fail(`daily-advice: ${cancelled.reason}`);
          advice = cancelled.state;
          saveAdvice();
          return ctx.ui.notify(`daily-advice: ${cancelled.reason}`, "info");
        }
        const candidate = queue(liveModels(ctx)).candidates.find(c => c.key === key);
        if (!candidate) return fail(`daily-advice: ${key} is not on today's queue`);
        if (candidate.reason) return fail(`daily-advice: ${key} excluded (${candidate.reason}); externally owned and disputed items get no advice`);
        if (verb === "consult") {
          const [trigger, ...question] = rest;
          if (!trigger || !question.length) return fail("usage: /daily-advice consult <KEY> <conflict|scope|design|diagnosis|user> <one question>");
          advice = { ...advice, armed: { taskKey: key, trigger, question: question.join(" ") } };
          return ctx.ui.notify(`Consultation armed for ${key.toUpperCase()} (${trigger}). Launch it now as planner ${config.planner} with label advice:${key} and a packet (objective, constraints, verified excerpts, failed options, the one question). Planner missing parks only this question; cap ${CONSULT_CAP}/day.`, "info");
        }
        const owner = candidate.run?.owner ?? "main";
        const decided = decideAdvice(advice, { taskKey: key, adopt: verb === "adopt", evidenceRevision: candidate.revision, owner, segment: active.segment, mode: active.mode });
        advice = decided.state;
        saveAdvice();
        outcome(decided.action);
        ctx.ui.notify(`daily-advice: ${decided.reason}`, decided.action === "adopted" ? "info" : "warning");
      } catch (error) { fail(`daily-advice: ${String(error)}`); }
    },
  });

  // Sent by the watcher when a merge changed the playbook, the briefs or this extension.
  pi.registerCommand("daily-update", {
    description: "Reload the daily extension and resume today's run with the new playbook",
    handler: async (_args, ctx) => {
      if (!ownsDay(session) || !existsSync(paths().runState)) return ctx.ui.notify("Only the running day's owner can update", "error");
      current();
      const marker = paths().resumeMarker;
      writeFileSync(marker, `${session}\n`, { mode: 0o600 });
      try { await ctx.reload(); }
      catch (error) {
        if (readIfExists(marker).trim() === session) rmSync(marker);
        throw error;
      }
    },
  });
  const watch = registerWatch(pi, () => ui, () => session, think, current, setWatching, () => queue().idle, outcome, () => queue());

  // Every session's questions go to the decisions deck (ask.ts, mod/ask.ts); subagents ask nobody.
  let followupTimer: ReturnType<typeof setInterval> | undefined;
  let questionTimer: ReturnType<typeof setInterval> | undefined;
  let questionWatch: FSWatcher | undefined;
  if (!process.env.PI_SUBAGENT) {
    let deliverAs: "steer" | "followUp" | "nextTurn" = "nextTurn";
    const ask = new AskBackstop({
      agentsRunning: () => piSubRunning(session),
      note: (content) => pi.sendMessage({ customType: "decisions", content, display: false }, { deliverAs }),
      nudge: (content) => {
        if (watch.active()) think("high");
        pi.sendMessage({ customType: "decisions", content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
      },
    });
    // This session's open questions show here as well as in the deck, and a typed message answers
    // the newest one; an answer from the deck closes it here (question.ts).
    const qui = () => ui as QuestionUi;
    pi.registerEntryRenderer(QUESTION_ENTRY, (entry, _opts, theme) => {
      const lines = ((entry as { data?: { lines?: unknown } }).data?.lines ?? []) as string[];
      const paint = (i: number, s: string) => (i === 0 ? theme.fg("accent", theme.bold(s)) : theme.fg("muted", s));
      return { render: (width: number) => lines.map((l, i) => paint(i, fitLine(l, width))), invalidate() {} };
    });
    const waiting = new Set<string>();
    const mirror = new QuestionMirror({
      list: decideList,
      show: async (id) => readCard(id),
      now: () => Date.now(),
      opened: (q) => pi.appendEntry(QUESTION_ENTRY, { lines: [...questionLines(q), "   answer here, or in the deck"] }),
      render: (open) => qui()?.setWidget?.(QUESTION_ENTRY, open.length ? [widgetLine(open)] : undefined),
      closed: (q, outcome, here) => pi.appendEntry(QUESTION_ENTRY, { lines: [closedLine(q.id, outcome, here)] }),
    });
    const checkQuestions = () => {
      if (mirror.active) void mirror.tick().catch(() => {});
    };
    questionTimer = setInterval(checkQuestions, QUESTION_MS);
    questionTimer.unref?.();
    try {
      // the deck rewrites the card file on an answer: react at once rather than at the next tick
      questionWatch = watchFile(queueDir(), checkQuestions);
      questionWatch.on("error", () => questionWatch?.close());
      questionWatch.unref?.();
    } catch {
      // no queue folder yet: the timer still notices
    }
    pi.on("tool_execution_start", (event) => {
      if (event.toolName === ASK || event.toolName === WAIT) waiting.add(event.toolCallId);
      if (event.toolName === ASK || event.toolName.toLowerCase().includes("decide")) followups?.noteCard();
    });
    pi.on("tool_execution_end", (event) => {
      waiting.delete(event.toolCallId);
    });

    pi.on("input", async (event) => {
      if (event.source !== "extension" && !event.images?.length) {
        const route = routeInput(mirror.questions, event.text, waiting.size > 0);
        if (route) {
          mirror.answeredHere(route.id);
          const err = await decide(route.args);
          if (err) mirror.answeredHere(route.id, false);
          else {
            checkQuestions();
            return route.passThrough ? { action: "transform" as const, text: route.passThrough } : { action: "handled" as const };
          }
          qui()?.notify?.(`decisions: ${route.id} was not answered (${err}); your message went to the agent`, "warning");
        }
      }
      try {
        deliverAs = event.streamingBehavior ?? "nextTurn";
        ask.onInput(event.source, event.streamingBehavior);
      } catch {
        // never lose the user's input because the note failed
      }
      return undefined;
    });
    pi.on("agent_end", (event) => {
      try {
        ask.onAgentEnd(event.messages as never);
      } catch {
        // a failed check only skips the nudge
      }
    });
    pi.on("tool_call", (event) => {
      try {
        mirror.onToolCall(event.toolName, event.input);
        checkQuestions();
      } catch {
        // the question shows in the deck either way
      }
      return ask.onToolCall(event.toolName);
    });

    // and the user's follow-ups on its answer cards come back to it (followup.ts, mod/followup.ts)
    // declared here so the card-creating tool calls below can raise its poll rate
    let followups: FollowupDelivery | null = null;
    const followupDelivery = new FollowupDelivery({
      list: decideList,
      session: decisionsSession(),
      send: (content) => {
        if (watch.active()) think("high");
        pi.sendMessage({ customType: "decisions", content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
      },
    });
    followups = followupDelivery;
    followupTimer = setInterval(() => void followupDelivery.tick().catch(() => {}), FOLLOWUP_MS);
    followupTimer.unref?.();
  }

  pi.on("session_shutdown", () => {
    measured.shutdown();
    watch.stop();
    clearInterval(followupTimer);
    clearInterval(questionTimer);
    questionWatch?.close();
  });

  const stablePrompt = process.env.PI_DAILY_STABLE_PROMPT === "1";
  const readRun = (ctx: ExtensionContext) => {
    const section = runStateSection(stablePrompt);
    if (section) {
      for (const key of newlyNeedsYou(readIfExists(paths().runState))) {
        ctx.ui?.notify?.(`run-day needs you: ${key}`, "warning");
      }
    }
    return section;
  };
  const readQueueSection = (ctx: ExtensionContext) => {
    return queueText(queue(liveModels(ctx))) +
      `\nReview lane: ${reviews.filter(r => !r.consumed).length}/${REVIEW_CAP} reserved (independent of work slots).` +
      reviews.filter(r => !r.consumed).map(r => `\n${r.label}: ${r.id ? `${r.id}${readExit(r.id) ? " finished; read subagent_result" : " outstanding"}` : "launch uncertain; reconcile, never retry"}`).join("") +
      `\nPlanner advice: ${advice.consultations}/${CONSULT_CAP} consultations today; planner ${liveModels(ctx).includes(config.planner) ? `${config.planner} available` : `${config.planner} unavailable (affected question parked)`}. Advice is not approval; a fallback model is never planner advice.`;
  };

  // before_agent_start runs once per prompt, not once per tool loop. Only project the
  // snapshot onto the request copy, after all tool results, never onto the session branch.
  if (stablePrompt) pi.on("context", (event, ctx) => {
    latestCtx = ctx;
    const messages = event.messages.filter(m => m.role !== "custom" || m.customType !== DAILY_CONTEXT);
    try {
      if (ownsDay(session)) {
        const control = current();
        const run = readRun(ctx);
        const pending = control?.mode === "v2" ? readQueueSection(ctx) : null;
        if (run || pending) messages.push({ role: "custom", customType: DAILY_CONTEXT, display: false,
          timestamp: Date.now(), content: dailySnapshot(run, pending) });
      }
    } catch {
      // Missing or stale control/read failure: never replay an earlier snapshot.
    }
    return { messages };
  });

  // Mutate Pi's structured sections so the provider sees the policy, not a forced prompt.
  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    let section: string | null = null;
    try {
      if (ownsDay(session)) {
        current();
        section = stablePrompt ? RUN_POINTER : readRun(ctx);
      }
    } catch {
      section = null; // never lose a turn because the day context failed
    }
    let directions: string | null = null;
    try {
      directions = directionsSection();
    } catch {
      directions = null;
    }

    let systemMap: string | null = null;
    try {
      systemMap = systemMapSection();
    } catch {
      systemMap = null;
    }

    const fitted = fitSections(section, directions, systemMap,
      stablePrompt && section ? { room: STATIC_ROOM, directionsFirst: true } : undefined);
    // Omitting a key on a later turn is what removes it: pi diffs sections by name.
    const sections = event.systemPromptOptions.sections;
    if (active && active.date === paths().today) {
      try {
        current();
        if (stablePrompt && !section) throw new Error("Daily ownership unavailable");
        if (active.mode === "v2") sections.daily_queue = stablePrompt ? QUEUE_POINTER : readQueueSection(ctx);
        sections.daily_models = `Daily mode: ${active.mode}. ${workerInstructions(config, ctx)}` +
          (reconcile ? " Profile switch: reconcile only this turn. Read both states, pending inbox and all agent/round IDs. No stops, launches, cursor resets or external takeovers. Ignore late planner advice. Keep unresolved IDs reserved." : "");
      } catch { sections.daily_models = "Daily control unavailable. Stop daily work; do not dispatch."; }
    }
    if (fitted.runState) sections.daily_run_state = fitted.runState;
    if (fitted.directions) sections.standing_directions = fitted.directions;
    if (fitted.systemMap) sections.system_map = fitted.systemMap;
  });

  pi.on("tool_result", (event, ctx) => {
    latestCtx = ctx;
    if (!active) { pendingVerified.clear(); return; }
    if (event.toolName !== "subagent") reconcileReviews();
    const resultPath = String((event.input as { path?: unknown })?.path ?? "");
    const resolvedResultPath = resultPath.startsWith("~/") ? join(process.env.HOME ?? "", resultPath.slice(2)) : resultPath;
    if (!event.isError && event.toolName === "read" && isTodaysDiary(resolvedResultPath, active.date)) {
      // Only a complete plan actually returned by read acknowledges a changed brief.
      const block = extractBlock(event.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n"));
      if (block && block === extractBlock(readIfExists(paths().diary))) observedPlan = block;
    }
    if (!event.isError && ["edit", "write"].includes(event.toolName) && isTodaysDiary(resolvedResultPath, active.date))
      observedPlan = extractBlock(readIfExists(paths().diary)) ?? "";
    if (event.toolCallId && pendingVerified.has(event.toolCallId)) {
      const keys = pendingVerified.get(event.toolCallId)!;
      pendingVerified.delete(event.toolCallId);
      if (!event.isError) for (const _key of keys) outcome("verified");
    }
    if (reservations.length && ["edit", "write", "bash"].includes(event.toolName)) {
      try { queue(); } catch (error) { ui?.notify?.(`Daily queue reconcile failed: ${String(error)}`, "warning"); }
    }
    if (event.toolName === "bash") {
      const gate = /^(?:[^\s]*\/)?review-gate\s+([\w./-]+)\s+(\d+)$/.exec(String(event.input?.command ?? "").trim());
      const show = /^(?:[^\s]*\/)?decide\s+show\s+(D-\d+)$/.exec(String(event.input?.command ?? "").trim());
      if (show) {
        const id = show[1];
        shown.delete(id);
        if (event.isError) return;
        const card = readCard(id).trim();
        const key = /^key: ([\w-]+)$/m.exec(card.split("\n---")[0])?.[1].toLowerCase();
        if (!key || !/^status: answered$/m.test(card.split("\n---")[0])) return;
        const candidate = queue([], true).candidates.find(c => c.aliases.includes(key));
        if (!candidate || candidate.actionBlock || !event.content.some(c => c.type === "text" && c.text.trim() === card))
          return { content: [{ type: "text" as const, text: `${id}: reconcile before acting (${candidate?.actionBlock || "unverified card or plan key"}). No cancellation inferred.` }], isError: true };
        shown.set(id, { key, revision: candidate.revision, card });
      }
      if (gate) {
        const mr = `${gate[1]}!${gate[2]}`;
        if (event.isError) gates.delete(mr); else gates.add(mr);
      }
    }
    const review = reviews.find(r => event.toolName === "subagent" ? r.call === event.toolCallId : r.id === (event.input as { id?: string })?.id);
    if (review && event.toolName === "subagent_result") {
      const info = parseSubagentResultDetails(event.details);
      if (!event.isError && review.id && !review.consumed && info && info.id === review.id &&
          info.terminal && info.status === "done" && info.complete) {
        try {
          current();
          if (reviewCurrent(queue(), review)) {
            reviews = reviews.map(r => r === review ? { ...r, consumed: true } : r);
            saveQueue();
          }
        } catch { /* fail closed: reconcile rather than consume */ }
      }
      return;
    }
    if (review && event.toolName === "subagent") {
      const id = (event.details as { id?: string })?.id;
      if (event.isError && !review.id) reviews = reviews.filter(r => r !== review);
      else if (!event.isError && !review.id && id && /^[\w-]+$/.test(id) &&
        !reviews.some(r => r.id === id) && !reservations.some(r => r.id === id)) {
        reviews = reviews.map(r => r === review ? { ...r, id } : r);
        outcome("dispatch");
      } else return;
      saveQueue();
      return;
    }
    if (event.toolName === "subagent" && event.isError) {
      // A synchronous tool error is known-not-launched (no job exists): release the
      // reservation/consultation created at tool_call so the key/question is not wedged.
      // Uncertain launches (a reservation already bound to an id) stay fail-closed in queue.ts.
      const consultCacheKey = pendingConsult.get(event.toolCallId);
      if (consultCacheKey) {
        pendingConsult.delete(event.toolCallId);
        const fresh = advice.records.find(r => r.cacheKey === consultCacheKey && r.status === "inflight" && r.call === event.toolCallId && !r.agentId);
        if (fresh) {
          advice = { ...advice, consultations: Math.max(0, advice.consultations - 1), records: advice.records.filter(r => r !== fresh) };
          saveAdvice();
        }
      } else {
        const hold = reservations.find(h => h.call === event.toolCallId && !h.id);
        if (hold) {
          reservations = reservations.filter(h => h !== hold);
          if (hold.route === "review") {
            const gate = pendingReviewGates.get(event.toolCallId);
            if (gate) gates.add(gate);
          }
          pendingReviewGates.delete(event.toolCallId);
          saveQueue();
        }
      }
      return;
    }
    if (event.toolName !== "subagent") return;
    const consultKeyForCall = pendingConsult.get(event.toolCallId);
    if (consultKeyForCall) {
      pendingConsult.delete(event.toolCallId);
      const id = (event.details as { id?: string })?.id;
      if (id && /^[\w-]+$/.test(id)) {
        advice = { ...advice, records: advice.records.map(r => r.cacheKey === consultKeyForCall && r.call === event.toolCallId
          ? { ...r, agentId: id, ...(r.status === "cancelled" ? { status: "inflight" as const, reason: undefined } : {}) } : r) };
        saveAdvice();
      }
      return;
    }
    const hold = reservations.find(h => h.call === event.toolCallId);
    const id = (event.details as { id?: string })?.id;
    if (!hold || hold.id || !id || !/^[\w-]+$/.test(id) || reservations.some(h => h.id === id)) return;
    reservations = reservations.map(h => h === hold ? { ...h, id } : h);
    pendingReviewGates.delete(event.toolCallId);
    saveQueue();
    outcome("dispatch");
    if (hold.rework) outcome("rework");
  });

  pi.on("message_end", event => {
    const m = event.message;
    if (m.role !== "custom" || m.customType !== "pi-sub" || typeof m.content !== "string") return;
    if (!active) return;
    const original = m.content;
    if (/^\[pi-sub (?:flag|idle)\]/.test(original) || /^\[pi-sub\] \d+ orphaned agent/.test(original)) return;
    const legacyCompletion = /^\[pi-sub\] (?:#\d+|\d+ subagents finished:)/.test(original);
    const parsed = m.details === undefined ? undefined : parseWakeDetails(m.details);
    if (m.details !== undefined && parsed === undefined) {
      if (!legacyCompletion) return;
      if (active.mode !== "v1" || reservations.length || reviews.length) outcome("stale");
      return { message: { ...m, content: "[pi-sub] invalid completion metadata; reconcile IDs, do not apply or relaunch.", details: undefined } };
    }
    const completion = parsed !== undefined || legacyCompletion;
    if (!completion) return; // notices are distinct from completion wakes
    if (parsed !== undefined && !parsed.blocks.every(b => b.end <= original.length)) {
      if (active.mode !== "v1" || reservations.length || reviews.length) outcome("stale");
      return { message: { ...m, content: "[pi-sub] invalid completion metadata; reconcile IDs, do not apply or relaunch.", details: undefined } };
    }
    const v1Fast = active.mode === "v1" && !reservations.length && !reviews.length;
    const legacyInfo = (part: string) => {
      const first = part.split("\n", 1)[0] ?? "";
      const label = /·\s*advice:([\w-]+)/.exec(first)?.[1].toLowerCase();
      const model = /\(([^)\s]+\/[^)\s]+)\)/.exec(first)?.[1] ?? "";
      const head = /\)\s+(done|failed|stopped)\b/.exec(first)?.[1];
      const pathId = /(?:^|\n)result: .*\/([\w-]+)\/result\.md[ \t]+activity: .*\/events\.jsonl(?:\r?\n)?$/.exec(part)?.[1];
      return { label, model, head, pathId };
    };
    // Planner advice: validated even after a rollback to v1, where late advice is ignored.
    const advicePart = (part: string, info: { label?: string; model?: string; head?: string }, id?: string): string | undefined => {
      const label = info.label;
      if (!label) return undefined;
      const model = info.model ?? "";
      const head = info.head;
      const inflight = advice.records.filter(r => r.taskKey === label && r.status === "inflight");
      // Match by the recorded agent id when available so concurrent questions for one
      // key cannot cross-attribute; fall back to most recent only when no inflight record
      // carries an id (e.g. a wake whose tool_result was unseen).
      let record = id ? inflight.find(r => r.agentId === id) : undefined;
      if (!record && (!id || inflight.every(r => !r.agentId))) record = inflight.at(-1);
      const stale = (why: string) => `[pi-sub] advice:${label}: ${why}; do not apply.`;
      if (!record) { outcome("stale"); return stale("unmatched consultation"); }
      if (head !== "done") {
        // Failed/stopped planner completions are never advice: mark rejected without
        // storing the error text, so a retry cannot reuse it as delivered advice.
        advice = { ...advice, records: advice.records.map(r => r === record ? { ...r, status: "rejected" as const, advice: undefined, reason: "planner did not complete" } : r) };
        saveAdvice();
        outcome("rejected");
        return stale("planner did not complete; rejected, error text not stored");
      }
      if (active?.mode !== "v2") return stale("late advice after v1 rollback");
      // Free advice has no queue item; its own recorded evidence/owner keep delivery from going falsely stale.
      const free = record.taskKey === FREE_KEY;
      let candidate: ReturnType<typeof queue>["candidates"][number] | undefined;
      if (!free) {
        try {
          current();
          const q = queue();
          if (!q.error) candidate = q.candidates.find(c => c.key === record.taskKey && !c.reason);
        } catch { candidate = undefined; }
      }
      const delivered = deliverAdvice(advice, { cacheKey: record.cacheKey, advice: part, model, planner: config.planner,
        evidenceRevision: free ? record.evidenceRevision : candidate?.revision ?? "", owner: free ? record.owner : candidate?.run?.owner ?? "", segment: active.segment, mode: active.mode });
      advice = delivered.state;
      saveAdvice();
      if (delivered.action !== "delivered") { outcome(delivered.action === "rejected" ? "rejected" : "stale"); return stale(delivered.reason); }
      return part;
    };
    const completionPart = (part: string, id?: string): string | undefined => {
      if (!id || active?.mode === "v1" && !reservations.some(h => h.id === id) && !reviews.some(r => r.id === id)) return undefined;
      try {
        current();
        const q = queue();
        const review = reviews.find(r => r.id === id);
        if (review ? reviewCurrent(q, review) : resultCurrent(q, id)) return undefined;
      } catch { /* report remains on disk for reconciliation */ }
      outcome("stale");
      return `[pi-sub] ${id}: stale or unmatched completion; reconcile IDs, do not apply or relaunch.`;
    };
    if (parsed === undefined) {
      // Legacy wakes without metadata keep the old text form with head/path parsing.
      const parts = original.split(/\n\n(?=\[pi-sub\] #)/);
      if (v1Fast) {
        const content = parts.map(part => advicePart(part, legacyInfo(part), legacyInfo(part).pathId) ?? part).join("\n\n");
        return content !== original ? { message: { ...m, content } } : undefined;
      }
      outcome("wake");
      const content = parts.map(part => {
        const info = legacyInfo(part);
        const advised = advicePart(part, info, info.pathId);
        if (advised !== undefined) return advised;
        return completionPart(part, info.pathId) ?? part;
      }).join("\n\n");
      return content !== original ? { message: { ...m, content } } : undefined;
    }
    if (parsed.version === 2 && parsed.blocks.every(isRedactedBlock)) return;
    if (!v1Fast) outcome("wake");
    const replacements = new Map<number, string>();
    const handle = (i: number, b: WakeBlockBase, part: string, info: { label?: string; model?: string; head?: string }) => {
      const advised = advicePart(part, info, b.id);
      if (advised !== undefined) {
        if (advised !== part) replacements.set(i, advised);
        return;
      }
      if (v1Fast) return;
      const stale = completionPart(part, b.id);
      if (stale !== undefined) replacements.set(i, stale);
    };
    if (parsed.version === 1) {
      parsed.blocks.forEach((b, i) => {
        const part = original.slice(b.start, b.end);
        handle(i, b, part, legacyInfo(part));
      });
    } else {
      parsed.blocks.forEach((b, i) => {
        if (isRedactedBlock(b)) return;
        const part = original.slice(b.start, b.end);
        const label = /^advice:([\w-]+)$/i.exec(b.label)?.[1].toLowerCase();
        handle(i, b, part, { label, model: b.model, head: b.status });
      });
    }
    if (replacements.size === 0) return undefined;
    let content = "";
    let cursor = 0;
    if (parsed.version === 1) {
      const blocks: WakeBlockBase[] = [];
      parsed.blocks.forEach((b, i) => {
        content += original.slice(cursor, b.start);
        const start = content.length;
        content += replacements.get(i) ?? original.slice(b.start, b.end);
        const end = content.length;
        blocks.push({ id: b.id, ended_at: b.ended_at, start, end });
        cursor = b.end;
      });
      content += original.slice(cursor);
      return { message: { ...m, content, details: { version: 1, blocks } } };
    }
    const blocks: ParsedWakeBlock[] = [];
    parsed.blocks.forEach((b, i) => {
      content += original.slice(cursor, b.start);
      const start = content.length;
      content += replacements.get(i) ?? original.slice(b.start, b.end);
      const end = content.length;
      if (isRedactedBlock(b)) {
        blocks.push({ id: b.id, ended_at: b.ended_at, redacted: true, start, end });
      } else if (replacements.has(i)) {
        blocks.push({ id: b.id, ended_at: b.ended_at, redacted: true, start, end });
      } else {
        blocks.push({ id: b.id, ended_at: b.ended_at, role: b.role, status: b.status, model: b.model, label: b.label, start, end });
      }
      cursor = b.end;
    });
    content += original.slice(cursor);
    return { message: { ...m, content, details: { version: 2, blocks } } };
  });

  const rejectedCalls = new Set<string>();
  pi.on("tool_call", (event, ctx) => {
    latestCtx = ctx;
    const verdict = (() => {
    const rawPath = String((event.input as { path?: unknown })?.path ?? "");
    const targetPath = rawPath.startsWith("~/") ? join(process.env.HOME ?? "", rawPath.slice(2)) : rawPath;
    const p = paths();
    if (active?.mode === "v2" && !approved && (event.toolName === "subagent" ||
      (event.toolName === "run_day_watch" && (event.input as { action?: unknown })?.action === "start") ||
      (["edit", "write"].includes(event.toolName) &&
        (targetPath === p.runState || targetPath === join(p.stateDir, `${active.date}.pre-run.md`)))))
      return { block: true, reason: "Wait for the user's triage go ahead" };
    if (active && event.toolName === "bash") {
      const command = String(event.input.command ?? "").trim();
      const lines = command.split("\n").map(line => line.trim());
      const markers = lines.filter(line => line.startsWith("# daily-action"));
      const actions = markers.map(line => /^# daily-action[ \t]+([\w-]+)(?:[ \t]+(D-\d+))?[ \t]*$/.exec(line));
      if (actions.some(action => !action)) return { block: true, reason: "Use # daily-action KEY [D-n] on its own line" };
      const adds = lines.map(line => /^(?:[^\s]*\/)?decide\s+add\s+--key[=\s]+["']?([\w-]+)["']?(?=\s|$)/.exec(line)
      ).filter((match): match is RegExpExecArray => !!match);
      for (const action of actions) {
        if (!action) continue;
        const key = action[1].toLowerCase();
        const id = action[2];
        try {
          current();
          const candidate = queue([], true).candidates.find(c => c.aliases.includes(key));
          if (reconcile || selecting || !candidate || candidate.actionBlock)
            return { block: true, reason: `${key}: ${candidate?.actionBlock || "reconcile plan and ownership"}; do not act or infer cancellation` };
          if (id) {
            const pending = shown.get(id);
            if (!pending || !candidate.aliases.includes(pending.key) || pending.revision !== candidate.revision || pending.card !== readCard(id).trim())
              return { block: true, reason: `Stale or unverified decision; reconcile with decide show ${id} before acting` };
          }
        } catch (error) { return { block: true, reason: String(error) }; }
      }
      for (const add of adds) {
        const key = add[1].toLowerCase();
        try {
          current();
          const candidate = queue([], true).candidates.find(c => c.aliases.includes(key));
          if (reconcile || selecting || !candidate || candidate.actionBlock)
            return { block: true, reason: `${key}: ${candidate?.actionBlock || "reconcile plan and ownership"}; do not act or infer cancellation` };
        } catch (error) { return { block: true, reason: String(error) }; }
      }
    }
    const resultId = (event.input as { id?: string })?.id;
    const guardedResult = event.toolName === "subagent_result" && (active?.mode === "v2" ||
      active && (reservations.some(h => h.id && h.id === resultId) || reviews.some(r => r.id && r.id === resultId)));
    if ((active || reloadError || selectionFailed || missingMarker) && (event.toolName === "subagent" || event.toolName === "subagent_stop" || guardedResult)) {
      if (reconcile || selecting) return { block: true, reason: "Reconcile the profile switch before changing jobs" };
      try {
        const consultInput = event.input as Record<string, string>;
        if (event.toolName === "subagent" && consultInput.role === "planner") {
          if (current()?.mode !== "v2") return { block: true, reason: "Planner consultation is v2-only; the parent model is never switched for advice" };
          const key = /^advice:([\w-]+)$/i.exec(consultInput.label ?? "")?.[1].toLowerCase();
          if (!key) return { block: true, reason: "Consultation label must be advice:<key>; arm it first with /daily-advice consult" };
          if ((consultInput.model ?? "").replace(/:[^:/]+$/, "") !== config.planner)
            return { block: true, reason: `Planner must be ${config.planner}; no silent paid or fallback substitution` };
          if (!watch.holdsLock() || !active?.watching || `${ctx.model?.provider}/${ctx.model?.id}` !== config.orchestrator ||
            !ctx.modelRegistry.getAvailable().some(m => `${m.provider}/${m.id}` === config.orchestrator))
            return { block: true, reason: "Check v2 watcher, ownership and parent model" };
          // advice:free is a free-form question in an active user turn: no queue item, no arming,
          // multi-line allowed; every other gate (model, watcher, interactive, cap, inflight) stays.
          const free = key === FREE_KEY;
          const candidate = free ? undefined : queue(liveModels(ctx)).candidates.find(c => c.key === key);
          if (!free && (!candidate || candidate.reason))
            return { block: true, reason: `No advice for ${key}: ${candidate?.reason ?? "not on today's queue"} (externally owned and disputed items are excluded)` };
          const parsed = parseConsultTask(consultInput.task ?? "");
          const armed = free ? undefined : advice.armed;
          const armedForSame = armed?.taskKey === key;
          if (armedForSame && armed?.question && parsed.question && armed.question.trim() !== parsed.question.trim())
            return { block: true, reason: "Question does not match the armed consultation" };
          // Manual arming is one launch path; a real active user turn lets the parent auto-launch.
          // Packet `Interactive: yes` alone never authorizes; armed-for-another-key neither blocks nor lends its question/trigger.
          const question = free ? (parsed.question ?? (consultInput.task ?? "").trim())
            : (parsed.question ?? (armedForSame ? armed?.question : undefined) ?? "");
          const trigger = free ? "user" : (parsed.trigger ?? (armedForSame ? armed?.trigger : undefined) ?? "");
          const interactive = free ? watch.autoConsultAllowed() : (parsed.interactive && (armedForSame || watch.autoConsultAllowed()));
          const pool = liveModels(ctx);
          const plannerAvailable = pool.includes(config.planner) &&
            ctx.modelRegistry.getAvailable().some(m => `${m.provider}/${m.id}` === config.planner);
          const consulted = requestConsult(advice, { taskKey: key, evidenceRevision: candidate?.revision ?? "", question,
            trigger, owner: free ? "main" : candidate?.run?.owner ?? "", segment: active.segment,
            interactive, plannerAvailable });
          advice = consulted.state;
          if (consulted.action === "start" && consulted.record) {
            advice = { ...advice, ...(armedForSame ? { armed: undefined } : {}),
              records: advice.records.map(r => r.cacheKey === consulted.record!.cacheKey ? { ...r, call: event.toolCallId } : r) };
            pendingConsult.set(event.toolCallId, consulted.record.cacheKey);
            saveAdvice();
            outcome("consult");
            if (!armedForSame)
              ctx.ui?.notify?.(`Advice: consulting ${config.planner} on ${key.toUpperCase()} (${consulted.record.trigger})`, "info");
            return;
          }
          saveAdvice();
          if (consulted.action === "reuse" && consulted.record?.advice)
            return { block: true, reason: `Unchanged planner advice reused, no new consultation: ${consulted.record.advice.slice(0, 1200)}` };
                    return { block: true, reason: consulted.reason };
        }
        const control = current();
        if (control && event.toolName !== "subagent_stop") {
          const input = event.input as Record<string, string>;
          const legacy = control.mode === "v1";
          const label = input.label?.toLowerCase() ?? "";
          let q: ReturnType<typeof queue>;
          if (legacy && event.toolName === "subagent") {
            q = queue([], true);
            const base = label.replace(/-approach$/, "");
            const seenBefore = parseItems(`<!-- start-day:start -->\n${observedPlan}\n<!-- start-day:end -->`).some(item => {
              const ticket = ticketKey(item.text);
              const key = itemKey(item).toLowerCase();
              const [mr] = mrKeysOf(item.line);
              const reviewKey = mr ? mr.replaceAll("-", "").replace("!", "-").toLowerCase() : "";
              return [ticket, key, reviewKey, mr].some(alias => alias === label || alias === base);
            });
            const live = q.candidates.some(c => c.aliases.includes(label) || c.aliases.includes(base) ||
              c.label.toLowerCase() === label || c.label.toLowerCase() === base);
            const known = seenBefore || live;
            // Unkeyed read-only v1 research and unrelated work are not daily execution —
            // but a malformed queue or pause:all stops everything, matching v2.
            if (!known) {
              if (q.error || q.pauseAll)
                return { block: true, reason: q.error || "pause: all — no dispatch while the day is paused" };
              return;
            }
            if (!live && seenBefore)
              return { block: true, reason: `Use the first eligible label and role. plan changed; ${base} is no longer on today's plan; reconcile before acting` };
            if (input.role !== "worker" && !/^(?:p\d+|[\w-]+-\d+)(?:-approach)?$/.test(label)) return;
          } else {
            q = queue(legacy ? [] : liveModels(ctx), event.toolName === "subagent");
          }
          if (event.toolName === "subagent_result") {
            const review = reviews.find(r => r.id === input.id);
            if (review ? reviewCurrent(q, review) : resultCurrent(q, input.id)) return;
            outcome("stale");
            return { block: true, reason: "Stale result; reconcile current ownership, revision and IDs" };
          }
          if (!legacy && (!watch.holdsLock() || !active?.watching ||
            `${ctx.model?.provider}/${ctx.model?.id}` !== config.orchestrator ||
            !ctx.modelRegistry.getAvailable().some(m => `${m.provider}/${m.id}` === config.orchestrator)))
            return { block: true, reason: "Check v2 watcher, ownership and parent model" };
          if (!legacy && (label.startsWith("review:") || !["worker", "researcher"].includes(input.role))) {
            if (reservations.some(r => r.call === event.toolCallId)) throw new Error("Duplicate daily call ID");
            reviews = [...reviews, reserveReview(q, reviews, event.toolCallId, input, liveModels(ctx))];
            saveQueue();
            return;
          }
          const next = q.eligible[0];
          const approach = legacy && next?.route === "ticket" && !next.run?.stage && label === `${next.key}-approach` && input.role === "researcher";
          if (!next || (!approach && (next.label.toLowerCase() !== label || next.role !== input.role)) ||
            (!legacy && next.model !== input.model?.replace(/:high$/, "")) || !event.toolCallId || reservations.some(h => h.call === event.toolCallId))
            return { block: true, reason: `Use the first eligible label and role. ${legacy ? q.error || q.candidates.find(c => c.aliases.includes(label.replace(/-approach$/, "")) || c.label.toLowerCase() === label)?.blocked || `Next: ${next?.label ?? "none"}` : queueText(q)}` };
          if (next.run?.stage === "approved") {
            const approach = readIfExists(join(paths().stateDir, "scratch", `approach-${next.key}.md`)).trim();
            if (!approach || !input.task?.includes(approach)) return { block: true, reason: "Missing approved approach in brief" };
          }
          if (!legacy && next.route === "review") {
            const gate = next.run.mrs[0];
            gates.delete(gate);
            pendingReviewGates.set(event.toolCallId, gate);
          }
          const rework = next.run?.stage === "retry" || (next.run?.retries ?? 0) > 0;
          reservations = [...reservations, { call: event.toolCallId, key: next.key, route: approach ? "approach" : next.route, revision: next.revision, ...(rework ? { rework: true } : {}) }];
          saveQueue();
        }
      } catch (error) { return { block: true, reason: String(error) }; }
    }
    let reason: string | undefined;
    try {
      reason = guardVerdict(
        event.toolName,
        event.input as Record<string, unknown>,
        p.today,
        existsSync(p.runState),
        (msg) => friction("guard", msg),
      );
      if (!reason && active?.mode === "v2" && event.toolCallId && ["edit", "write"].includes(event.toolName) &&
          isTodaysDiary(targetPath, p.today)) {
        const keys = diaryTickKeys(event.toolName, event.input as Record<string, unknown>, readIfExists(targetPath));
        if (keys.length) {
          const rows = parseRunState(readIfExists(p.runState));
          const verified = keys.filter(key => {
            const row = rows.find(r => r.key === key.toLowerCase());
            return !!row && row.owner === "main" && ["auto", "review", "steps"].includes(row.cls);
          });
          if (verified.length) pendingVerified.set(event.toolCallId, verified);
        }
      }
    } catch {
      return; // a throwing guard must never block an unrelated edit
    }
    return reason ? { block: true, reason } : undefined;
    })();
    if (event.toolName === "subagent" && event.toolCallId) {
      if (verdict?.block) {
        if (!rejectedCalls.has(event.toolCallId)) {
          rejectedCalls.add(event.toolCallId);
          if (rejectedCalls.size > 500) rejectedCalls.delete(rejectedCalls.values().next().value!);
          outcome("rejected");
        }
      } else rejectedCalls.delete(event.toolCallId);
    }
    return verdict;
  });
  pi.on("tool_execution_end", event => {
    // Later guards can block an admitted call; Pi skips tool_result for these.
    if (event.toolName !== "subagent" || !event.isError || event.durationMs !== undefined || !event.toolCallId || rejectedCalls.has(event.toolCallId)) return;
    rejectedCalls.add(event.toolCallId);
    outcome("rejected");
    const before = reviews.length;
    reviews = reviews.filter(r => r.call !== event.toolCallId || !!r.id);
    const hold = reservations.find(h => h.call === event.toolCallId && !h.id);
    if (hold) {
      reservations = reservations.filter(h => h !== hold);
      if (hold.route === "review") {
        const gate = pendingReviewGates.get(event.toolCallId);
        if (gate) gates.add(gate);
      }
      pendingReviewGates.delete(event.toolCallId);
    }
    if (before !== reviews.length || hold) saveQueue();
  });
}

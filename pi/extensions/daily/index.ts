import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, watch as watchFile, writeFileSync, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
// The Claude Code plugin's harness-free parsers, imported in place so both
// harnesses read and write byte-identical state. Only the glue is pi-specific.
import { readExit, stateDir } from "../pi-sub/state.ts";
import { agentPath } from "./mod/agentfile.ts";
import { extractBlock } from "./mod/diary.ts";
import { applyEdit, checkTicks, denyMessage, isTodaysDiary } from "./mod/guard.ts";
import type { OnBlock } from "./mod/guard.ts";
import { messageFiles } from "./mod/inbox.ts";
import { claimsDayPrompt, formatOwner, ownerPath, parseOwner, receivesPings } from "./mod/owner.ts";
import { parseRunState } from "./mod/runstate.ts";
import { acquireLock, DayWatcher, INBOX_MS, releaseLock, WATCH_MS, type Exec } from "./watch.ts";
import { slackPath } from "./mod/slack.ts";
import { obligationMarkerPath, obligationsPath, runDayStateDir } from "./mod/obligations.ts";
import { recheckMarkerPath } from "./mod/waits.ts";
import { pruneDayState } from "./prune.ts";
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
import { defaults, loadDailyModels, workerInstructions } from "./models.ts";

const MAX_CHARS = 6000;
const BLOCK_MAX = 3000;
const AGENT_MAX = 2000;
const AGENT_MARK = "[agent notes truncated: run day-agent show]";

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

const cut = (s: string, n: number) => [...s].slice(0, n).join("");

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

/** The newest claim wins: this session's id in the same `<date>.owner` file Claude's mod writes. */
function claimDay(session: string): void {
  if (process.env.PI_SUBAGENT || !session) return;
  const p = paths();
  try {
    writeFileSync(ownerPath(p.stateDir, p.today), formatOwner(session));
  } catch {
    // a failed claim must never block the day starting
  }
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
export function runStateSection(): string | null {
  const p = paths();
  if (!existsSync(p.runState)) return null;

  const pending = existsSync(p.inbox) ? messageFiles(readdirSync(p.inbox)).length : 0;
  const inboxLine = pending
    ? `\n${pending} pending inbox message(s) in ${p.inbox}: process them first (run-day.md, section 7).`
    : "";
  const head =
    `A /run-day session is active for ${p.today}. Playbook: ~/.pi/agent/prompts/run-day.md (re-read it before acting on events).\n` +
    `Write rules: subagents never write ~/wiki, except ~/wiki/work/system/ and ~/wiki/tools/ when they change a system repo (dotfiles, decisions, articles), committed with wiki-commit; only this session writes diary markers, ~/wiki/work/projects/<p>/log entries and decisions; /end-day consolidates state.md.\n` +
    `owner=external:KEY in the run state means that item is in a side session: never dispatch it or start a review round for it.${inboxLine}` +
    finishedSection();

  const blockHead = `\n\n## Diary plan block (${p.diary})\n`;
  let stateText = `\n\n## Run state (${p.runState})\n${readFileSync(p.runState, "utf8")}`;
  let block = extractBlock(readIfExists(p.diary)) ?? "";

  // The run state is the tail and must survive: trim the diary block first.
  let room = MAX_CHARS - head.length - stateText.length - blockHead.length - 40;
  if (room > BLOCK_MAX) room = BLOCK_MAX;
  if (room <= 0) {
    block = "";
    stateText = cut(stateText, MAX_CHARS - head.length);
  } else if ([...block].length > room) {
    block = `${cut(block, room)}\n[plan block truncated]`;
  }

  const agentText = agentNotes(p.diary, MAX_CHARS - head.length - blockHead.length - [...block].length - stateText.length);
  return cut(`${head}${blockHead}${block}${agentText}${stateText}`, MAX_CHARS);
}

/** The agent notes section, cut on a full line to AGENT_MAX and to the `avail` characters the budget leaves. */
function agentNotes(diary: string, avail: number): string {
  const file = agentPath(diary);
  if (!existsSync(file)) return "";
  const notes = readFileSync(file, "utf8").replace(/\n+$/, "");
  if (!notes.trim()) return "";
  const agentHead = `\n\n## Agent notes (${file})\n`;
  let room = Math.min(AGENT_MAX, avail - [...agentHead].length);
  const chars = [...notes];
  if (chars.length <= room) return agentHead + notes;
  room -= AGENT_MARK.length + 1;
  let kept = "";
  if (room >= 100) {
    const h = chars.slice(0, room + 1).join("");
    const i = h.lastIndexOf("\n");
    kept = i < 0 ? "" : h.slice(0, i);
  }
  if (kept) return `${agentHead}${kept}\n${AGENT_MARK}`;
  return avail >= AGENT_MARK.length + 1 ? `\n${AGENT_MARK}` : "";
}

let directionsCache: { key: string; text: string } | null = null;

/**
 * The standing directions friction-ledger renders from ~/wiki/work/friction/directions.md,
 * cached until the file's mtime changes. A missing file or script, or a failing one,
 * is no section and never an error.
 */
export function directionsSection(): string | null {
  const file = join(process.env.FRICTION_WIKI ?? join(homedir(), "wiki/work/friction"), "directions.md");
  let key: string;
  try {
    key = `${file}:${statSync(file).mtimeMs}`;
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
    directionsCache = {
      key,
      text: text
        ? `## Standing directions\nRules the user gave in earlier sessions, active until retired. Follow them.\n${text}`
        : "",
    };
  }
  return directionsCache.text || null;
}

const MAP_MAX_BYTES = 3072;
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
        .decode(readFileSync(file).subarray(0, MAP_MAX_BYTES))
        .replace(/�+$/, "")
        .replace(/^# [^\n]*(\n|$)/, "");
      mapCache = { key, text: body.trim() ? `## System map\n${body}` : "" };
    }
    return mapCache.text || null;
  } catch {
    mapCache = null;
    return null;
  }
}

const TOTAL_MAX = 9000;
const CUT_MARK = "\n(cut)";

function fit(text: string | null, room: number): string | null {
  if (!text) return null;
  const chars = [...text];
  if (chars.length <= room) return text;
  return room > CUT_MARK.length ? chars.slice(0, room - CUT_MARK.length).join("") + CUT_MARK : null;
}

/**
 * The three injected sections within TOTAL_MAX characters, as Claude's session-start hook
 * keeps them: the run state is never cut (it is at most MAX_CHARS), the map takes what is
 * left, then the directions; each cut is marked.
 */
export function fitSections(runState: string | null, directions: string | null, systemMap: string | null) {
  let room = TOTAL_MAX - [...(runState ?? "")].length;
  const map = fit(systemMap, room);
  room -= [...(map ?? "")].length;
  return { runState, directions: fit(directions, room), systemMap: map };
}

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
function registerWatch(pi: ExtensionAPI, getUi: () => Ui, getSession: () => string, think: Think) {
  let timers: ReturnType<typeof setInterval>[] = [];
  const lockPath = () => join(paths().stateDir, "watch.lock");
  const send = (content: string, wake: boolean) => {
    if (wake) think(thinkingForWake(content));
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
    holdsLock: () => {
      try {
        return (JSON.parse(readFileSync(lockPath(), "utf8")) as { pid: number }).pid === process.pid;
      } catch {
        return false;
      }
    },
    lidAndGraphics,
    wake: (t) => send(t, true),
    note: (t) => send(t, false),
    notify: (m, level) => getUi()?.notify?.(m, level),
    friction: (kind, msg, source) => friction(kind, msg, source),
  });

  // for the Keep busy prompt (watch.ts checkBusy, mod/busy.ts)
  const activity = { turnRunning: false, userWrote: false };
  pi.on("input", (event) => {
    if (event.source === "extension") return;
    activity.userWrote = true;
    const text = String((event as { text?: unknown }).text ?? "");
    if (/^\/start-day(?:\s|$)/.test(text.trim())) {
      autoNameDaySession(pi);
      claimDay(getSession());
    }
    if (timers.length > 0 || /^\/run-day\b/.test(text.trim())) think("high");
  });
  pi.on("agent_start", () => {
    activity.turnRunning = true;
    reportSessionState("working");
  });
  pi.on("agent_end", () => {
    activity.turnRunning = false;
    reportSessionState("idle");
  });

  const stop = () => {
    for (const t of timers) clearInterval(t);
    timers = [];
    releaseLock(lockPath(), process.pid);
  };
  const tick = (fn: () => unknown) => () => {
    if (!watcher.active()) {
      stop(); // /end-day moved the run state away: the day is over
      getUi()?.notify?.("run-day ended: watcher stopped", "info");
      return;
    }
    if (!ownsDay(getSession())) {
      stop(); // a newer claim won: release the lock so the new owner can watch
      getUi()?.notify?.("run-day: another session claimed the day; watcher stopped", "info");
      return;
    }
    void fn();
  };
  const start = (): string => {
    if (!watcher.active()) return `No run state for ${paths().today}: nothing to watch. /run-day creates it.`;
    if (timers.length > 0) return "Already watching this day in this session.";
    const refused = acquireLock(lockPath(), { pid: process.pid, session: getSession() });
    if (refused) return `Not started: ${refused}. Only one pi session watches a day.`;
    claimDay(getSession());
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
        text = was ? "Watcher stopped." : "Watcher was not running.";
      } else text = timers.length > 0 ? "Watching this day in this session." : "Not watching in this session.";
      return { content: [{ type: "text" as const, text }], details: { action } };
    },
  } as never);

  return { stop, active: () => timers.length > 0 };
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
  let dailyConfigured = false;
  let reloadError = "";
  const configure = async (ctx: ExtensionContext) => {
    const next = loadDailyModels(join(dotfilesTop(), "pi", "daily-models.json"));
    const model = ctx.modelRegistry.getAvailable().find((m) => `${m.provider}/${m.id}` === next.orchestrator);
    if (!model) throw new Error(`orchestrator ${next.orchestrator} is unavailable or unauthenticated`);
    const previous = ctx.model;
    const previousThinking = ctx.thinkingLevel;
    try {
      if (!(await pi.setModel(model))) throw new Error(`cannot select orchestrator ${next.orchestrator}: authentication unavailable`);
    } catch (error) {
      // Pi checks auth before mutation, but persistence or other unexpected errors can occur afterwards.
      if (previous && ctx.model !== previous) {
        try { await pi.setModel(previous); pi.setThinkingLevel(previousThinking); }
        catch (restore) { throw new Error(`${String(error)}; restoring the previous model failed: ${String(restore)}`); }
      }
      throw error;
    }
    config = next;
    dailyConfigured = true;
    reloadError = "";
  };
  const reportConfigError = (error: unknown, ctx: { ui?: { notify?: (message: string, type: "error") => void } }) => {
    const message = `run-day: ${String(error)}; fix pi/daily-models.json and retry /run-day`;
    console.error(message);
    ctx.ui?.notify?.(message, "error");
  };
  pi.on("input", async (event, ctx) => {
    const runDay = /^\/run-day(?:\s|$)/.test(event.text.trim());
    // Only typed input claims (pi sources: interactive, rpc, extension): an injected
    // /run-day — the reload resume, /daily-update in another session — never moves the day.
    if (runDay && event.source !== "extension" && claimsDayPrompt(event.text)) claimDay(session);
    if (!ctx) return;
    if (!runDay) {
      if (reloadError) { reportConfigError(reloadError, ctx); return { action: "handled" as const }; }
      return;
    }
    try {
      await configure(ctx);
      pi.appendEntry("daily-models-active", {});
      if (event.source === "extension") setThinking(pi, config.routineThinking);
    } catch (error) {
      reportConfigError(error, ctx);
      return { action: "handled" as const };
    }
  });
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
    ui = ctx?.ui as Ui;
    session = ctx?.sessionManager?.getSessionId?.() ?? session;
    nameSession(pi.getSessionName?.());
    pruneDayState(paths().stateDir);
    // A reload keeps the day here: this session's watch.lock is still this pid and session.
    try {
      const held = JSON.parse(readFileSync(join(paths().stateDir, "watch.lock"), "utf8")) as { pid: number; session: string };
      if (held.pid === process.pid && held.session === session) claimDay(session);
    } catch {
      // no lock, or an unreadable one: nothing to reclaim
    }
    // The fresh copy after /daily-update's reload resumes the day with the new playbook, once.
    if ((event as { reason?: string })?.reason !== "reload") return;
    if (existsSync(paths().runState) && ctx.sessionManager.getBranch?.().some((entry) => entry.type === "custom" && entry.customType === "daily-models-active")) {
      try { await configure(ctx); }
      catch (error) { reloadError = String(error); reportConfigError(error, ctx); }
    }
    const marker = paths().resumeMarker;
    try {
      if (readFileSync(marker, "utf8").trim() !== session) return;
      rmSync(marker, { force: true });
    } catch {
      return;
    }
    think("low");
    void pi.sendUserMessage(`/run-day ${UPDATE_ARGS}`, { expandPromptTemplates: true, deliverAs: "followUp" });
  });

  // Sent by the watcher when a merge changed the playbook, the briefs or this extension.
  pi.registerCommand("daily-update", {
    description: "Reload the daily extension and resume today's run with the new playbook",
    handler: async (_args, ctx) => {
      writeFileSync(paths().resumeMarker, `${session}\n`);
      await ctx.reload();
    },
  });
  const watch = registerWatch(pi, () => ui, () => session, think);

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
    watch.stop();
    clearInterval(followupTimer);
    clearInterval(questionTimer);
    questionWatch?.close();
  });

  // before_agent_start, not context_with_system: measured on pi 1.2.0, a section added to the
  // system message there never reaches the provider request — pi rebuilds the system head from
  // its own sections. Mutating systemPromptOptions.sections does reach it.
  pi.on("before_agent_start", (event, ctx) => {
    let section: string | null = null;
    try {
      if (ownsDay(session)) {
        section = runStateSection();
        if (section) {
          for (const key of newlyNeedsYou(readIfExists(paths().runState))) {
            ctx.ui?.notify?.(`run-day needs you: ${key}`, "warning");
          }
        }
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

    const fitted = fitSections(section, directions, systemMap);
    // Omitting a key on a later turn is what removes it: pi diffs sections by name.
    const sections = event.systemPromptOptions.sections;
    if (dailyConfigured) sections.daily_models = workerInstructions(config, ctx);
    if (fitted.runState) sections.daily_run_state = fitted.runState;
    if (fitted.directions) sections.standing_directions = fitted.directions;
    if (fitted.systemMap) sections.system_map = fitted.systemMap;
  });

  pi.on("tool_call", (event, _ctx) => {
    let reason: string | undefined;
    try {
      const p = paths();
      reason = guardVerdict(
        event.toolName,
        event.input as Record<string, unknown>,
        p.today,
        existsSync(p.runState),
        (msg) => friction("guard", msg),
      );
    } catch {
      return; // a throwing guard must never block an unrelated edit
    }
    return reason ? { block: true, reason } : undefined;
  });
}

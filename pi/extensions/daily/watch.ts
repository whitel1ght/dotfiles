// The /run-day watcher for pi: the same work as the Claude plugin's
// hooks/register.tsx (watch, watchInbox), on the same harness-free parsers, so
// both harnesses turn changes-since output into identical [daily-event] lines.
// The session that runs the day starts it with the run_day_watch tool (index.ts).
import { closedRunKeys, type Queue } from "./queue.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { agentMrKeys, agentPath } from "./mod/agentfile.ts";
import { extractBlock, mrKeyFromRef, mrKeysOf, parseItems, ticketKey } from "./mod/diary.ts";
import { classify, formatNote, formatPrompt, parseEvents } from "./mod/events.ts";
import { inboxPacket, messageFiles, nextInbox } from "./mod/inbox.ts";
import { parseRunState } from "./mod/runstate.ts";
import { eventWaitSuffix, recheckDue, recheckPrompt } from "./mod/waits.ts";
import { isFullWake, outstanding, parseGraphics, parseLid, sleptBetween, WAKE_PREFIX } from "./mod/wake.ts";
import { REPORT_MARK } from "./mod/warm.ts";
import { PI_BUSY_PROMPT, nextAgentAt, nextNudged, shouldNudgeBusy } from "./mod/busy.ts";
import { nextPlanLines, piPlanPrompt, untracked } from "./mod/planlines.ts";
import { formatSlot, parseSlot, piSlackPrompt, slackDue } from "./mod/slack.ts";
import {
  dueOrOverdueObligations,
  foldObligations,
  matchingObligations,
  obligationDuePrompt,
  obligationEventPrompt,
  obligationMarkerPath,
  obligationsPath,
} from "./mod/obligations.ts";
import { parsePrint, shouldResume } from "./mod/update.ts";

export const WATCH_MS = 180_000;
export const INBOX_MS = 30_000;

const BLIND_PROBES = 3;
// A dark wake leaves the sleep pending, so without a backoff the lid/display probe runs every
// tick all night; 5 min is soon enough to catch the display coming on.
const PROBE_BACKOFF_MS = 300_000;
// changes-since drives Jira and GitLab on every tick; a failure repeats for a while.
const EVENT_BACKOFF_MS = 300_000;

export type Exec = { code: number; stdout: string; stderr: string };

export type WatchDeps = {
  paths: () => {
    runState: string;
    diary: string;
    playbook: string;
    slack: string;
    seen: string;
    today: string;
    obligations?: string;
    obligationsMarker?: string;
    recheckMarker: string;
  };
  v2?: () => boolean;
  idle?: () => boolean;
  reconciliation?: () => Queue;
  suppressed?: () => void;
  /** changes-since --cursor run-day */
  changes: () => Promise<Exec>;
  listInbox: () => string[];
  /** A message file's text, read only when waking for fresh inbox files. */
  readInbox?: (name: string) => string;
  /** True while this session holds watch.lock. */
  holdsLock: () => boolean;
  /** Raw output of ioreg (lid) and pmset systemstate (display); an empty string when unreadable. */
  lidAndGraphics: () => Promise<{ lid: string; systemstate: string }>;
  /** Add a message and start a turn on it. */
  wake: (text: string) => void;
  /** Add a message for the next turn, without starting one. */
  note: (text: string) => void;
  notify: (message: string, level: "info" | "warning") => void;
  friction: (kind: string, msg: string, source: string) => void;
};

const firstLine = (s: string) => s.split("\n")[0].trim();
const readOr = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const eventIdentity = (ev: unknown) => {
  const value = ev as Record<string, unknown>;
  return JSON.stringify(Object.keys(value).sort().map((key) => [key, value[key]]));
};
const planKey = (diary: string, state: string) => JSON.stringify([extractBlock(diary), state.match(/^priority:.*$/m)?.[0]]);

export class DayWatcher {
  private checking = false;
  private failed = false;
  private seen: string[] = [];
  private seenLoaded = false;
  private prevTickAt: number | null = null;
  private pendingSince: number | null = null;
  private nextProbeAt = 0;
  private eventsUntil = 0;
  private blindProbes = 0;
  private lastPlan?: string;
  private lastIdle?: string;
  private closure = { revision: "", attempts: 0, total: 0, next: 0 };
  private previousEvents = new Set<string>();
  private busyNudged = false;
  private busyAgentAt = 0;
  private planSeen: string[] = [];
  private updateSent = false;
  private slackFailed = false;
  private obligationsFailed = false;
  private recheckFailed = false;
  private deps: WatchDeps;

  constructor(deps: WatchDeps) {
    this.deps = deps;
  }

  /** What this session already announced, read back from disk: a reload starts empty otherwise. */
  private ensureSeen(): void {
    if (this.seenLoaded) return;
    this.seenLoaded = true;
    for (const line of readOr(this.deps.paths().seen).split("\n")) {
      const [kind, ...rest] = line.split(" ");
      const entry = rest.join(" ");
      if (!entry) continue;
      if (kind === "i") this.seen.push(entry);
      else if (kind === "p") this.planSeen.push(entry);
      else if (kind === "c") {
        try {
          const c = JSON.parse(entry);
          if (typeof c.revision === "string" && [c.attempts, c.total, c.next].every(n => Number.isSafeInteger(n) && n >= 0)) this.closure = c;
        } catch { /* ignore an incomplete marker */ }
      }
    }
  }

  private saveSeen(): void {
    try {
      writeFileSync(this.deps.paths().seen, [...this.seen.map((s) => `i ${s}`), ...this.planSeen.map((s) => `p ${s}`), `c ${JSON.stringify(this.closure)}`].join("\n"));
    } catch {
      // the next tick retries; announcement state is not worth failing a day over
    }
  }

  active(): boolean {
    return existsSync(this.deps.paths().runState);
  }

  seedPlan(): void {
    const p = this.deps.paths();
    this.lastPlan = this.deps.v2?.() ? planKey(readOr(p.diary), readOr(p.runState)) : undefined;
  }

  async checkEvents(): Promise<void> {
    if (this.checking || !this.active() || Date.now() < this.eventsUntil) return;
    this.checking = true;
    try {
      const ran = await this.deps.changes();
      if (ran.code !== 0) {
        if (!this.failed) {
          const why = `changes-since failed (exit ${ran.code}): ${firstLine(ran.stderr)}`;
          this.deps.notify(`run-day: ${why}. Events are not reaching this session.`, "warning");
          // changes-since logs its own service_down; only its timeout is invisible to it
          if (ran.code === 124 || /timed? ?out/i.test(ran.stderr)) this.deps.friction("timeout", why, "changes-since");
        }
        this.failed = true;
        this.eventsUntil = Date.now() + EVENT_BACKOFF_MS;
        return;
      }
      if (this.failed) this.deps.notify("run-day: changes-since is working again", "info");
      this.failed = false;
      const skipped = firstLine(ran.stderr);
      if (skipped.includes("cursor") && skipped.includes("skipped")) this.deps.notify(`run-day: ${skipped}`, "warning");

      const p = this.deps.paths();
      const items = parseItems(readOr(p.diary));
      const runs = parseRunState(readOr(p.runState));
      const ctx = {
        mrKeys: new Set([
          ...items.flatMap((i) => mrKeysOf(i.line)),
          ...agentMrKeys(readOr(agentPath(p.diary))),
          ...runs.flatMap((r) => r.mrs.map(mrKeyFromRef)).filter((k) => k !== ""),
        ]),
        ticketKeys: new Set(items.map((i) => ticketKey(i.text)).filter((k) => k !== "")),
      };
      const obligations = foldObligations(readOr(p.obligations ?? obligationsPath(dirOf(p.runState)))).obligations;
      const prompts: string[] = [];
      const v2 = this.deps.v2?.();
      if (!v2) this.previousEvents.clear();
      const batch = new Set<string>();
      const parsed = parseEvents(ran.stdout);
      if (v2 && parsed.bad) this.deps.notify(`run-day: ${parsed.bad} unreadable event(s)`, "warning");
      for (const ev of parsed.events) {
        try {
          const matched = matchingObligations(obligations, ev);
          const wait = eventWaitSuffix(runs, ev, p.today);
          const waitReason = /\bwaiting on (\S+)/.exec(wait)?.[1] ?? "";
          const waitEvent = !!v2 && !!waitReason && !wait.includes("not due until") &&
            ((ev.kind === "approved" && waitReason === "approval") || (ev.kind === "pipeline_fixed" && waitReason === "pipeline"));
          const isPrompt = classify(ev, ctx) === "prompt" || matched.length > 0 || waitEvent;
          if (v2 && isPrompt && ev.at && ev.url && !matched.length) {
            const key = eventIdentity(ev);
            const duplicate = batch.has(key) || this.previousEvents.has(key);
            batch.add(key);
            if (duplicate) { this.deps.suppressed?.(); continue; }
          }
          if (isPrompt) prompts.push([formatPrompt(ev) + wait, ...matched.map(obligationEventPrompt)].join("\n"));
          else this.deps.note(formatNote(ev));
        } catch {
          // one malformed event never costs the others
        }
      }
      if (prompts.length > 0) this.deps.wake(prompts.join("\n"));
      if (v2) {
        for (const key of batch) {
          this.previousEvents.delete(key);
          this.previousEvents.add(key);
        }
        while (this.previousEvents.size > 500) {
          const oldest = this.previousEvents.values().next().value;
          if (oldest !== undefined) this.previousEvents.delete(oldest);
        }
      }
    } catch (err) {
      if (!this.failed) {
        const why = err instanceof Error ? err.message : String(err);
        this.deps.notify(`run-day watcher: ${why}`, "warning");
        this.deps.friction(/timed? ?out/i.test(why) ? "timeout" : "tool_error", `daily watcher: ${why}`, "changes-since");
      }
      this.failed = true;
      this.eventsUntil = Date.now() + EVENT_BACKOFF_MS;
    } finally {
      this.checking = false;
    }
  }

  /**
   * Called on the 30 s tick. A gap since the last tick means the machine slept; on a full wake
   * (display on) with work outstanding it returns the prompt telling the session to run the
   * Wake check, once. The gap is recorded before anything that could throw.
   */
  async checkWake(now: number): Promise<string | null> {
    const prev = this.prevTickAt;
    this.prevTickAt = now;
    const watching = this.deps.holdsLock() && this.active() && !readOr(this.deps.paths().diary).includes(REPORT_MARK);
    if (!watching) {
      this.pendingSince = null;
      this.blindProbes = 0;
      return null;
    }
    if (prev !== null && sleptBetween(prev, now)) {
      this.pendingSince ??= prev;
      this.nextProbeAt = 0;
    }
    if (this.pendingSince === null || now < this.nextProbeAt) return null;

    const probed = await this.deps.lidAndGraphics();
    const lid = parseLid(probed.lid);
    const graphics = parseGraphics(probed.systemstate);
    if (lid === null && graphics === null) {
      if (++this.blindProbes < BLIND_PROBES) return null;
      this.blindProbes = 0;
      this.pendingSince = null;
      this.deps.notify("daily wake: cannot read lid or display state; no wake nudge for this sleep", "info");
      return null;
    }
    this.blindProbes = 0;
    if (!isFullWake(lid, graphics)) {
      this.nextProbeAt = now + PROBE_BACKOFF_MS;
      return null;
    }
    // Another tick may have taken this wake while the probe ran.
    const since = this.pendingSince;
    if (since === null) return null;
    this.pendingSince = null;
    // Only whether the inbox has anything: checkInbox sends fresh filenames and content on the same tick.
    const hasInbox = messageFiles(this.deps.listInbox()).length > 0;
    if (outstanding(parseRunState(readOr(this.deps.paths().runState))).length === 0 && !hasInbox) return null;
    return `${WAKE_PREFIX} woke after ${Math.round((now - since) / 60_000)} min: run the Wake check of /run-day (section 10).`;
  }

  /** Called on the 30 s tick, between turns: one prompt per plan line with no run-state line (mod/planlines.ts). */
  checkPlan(turnRunning: boolean): string | null {
    if (turnRunning || !this.deps.holdsLock() || !this.active()) return null;
    const p = this.deps.paths();
    const diary = readOr(p.diary);
    if (diary.includes(REPORT_MARK)) return null;
    this.ensureSeen();
    const state = readOr(p.runState);
    const { fresh, seen } = nextPlanLines(untracked(parseItems(diary), parseRunState(state)), this.planSeen);
    this.planSeen = seen;
    this.saveSeen();
    if (this.deps.v2?.()) {
      const plan = planKey(diary, state);
      const changed = this.lastPlan !== undefined && this.lastPlan !== plan;
      this.lastPlan = plan;
      if (changed && !fresh.length) return "[daily-plan] Plan or priority changed: reconcile before dispatch.";
    } else this.lastPlan = undefined;
    return fresh.length > 0 ? piPlanPrompt(fresh.length) : null;
  }

  /**
   * Called on the 30 s tick, between turns: from 15:00 local time, every 20 min, 20 checks (until 21:30), the
   * /slack-check prompt (mod/slack.ts). The slot is recorded first, so a failing write never
   * repeats it every tick.
   */
  checkSlack(turnRunning: boolean, localMinutes: number | null): string | null {
    const p = this.deps.paths();
    try {
      const slot = slackDue({
        isOwner: this.deps.holdsLock(),
        dayRunning: this.active() && !readOr(p.diary).includes(REPORT_MARK),
        turnRunning,
        localMinutes,
        lastSlot: parseSlot(existsSync(p.slack) ? readFileSync(p.slack, "utf8") : null),
      });
      if (slot === null) return null;
      writeFileSync(p.slack, formatSlot(slot));
      this.slackFailed = false;
      return piSlackPrompt(slot);
    } catch (err) {
      if (!this.slackFailed) this.deps.friction("tool_error", `slack check not sent: ${err instanceof Error ? err.message : String(err)}`, "daily-slack");
      this.slackFailed = true;
      return null;
    }
  }


  /**
   * Called on the 30 s tick, between turns: one prompt per date when an open obligation is due
   * or overdue, recorded first in <date>.obligations (mod/obligations.ts).
   */
  checkObligations(turnRunning: boolean, date: string): string | null {
    if (turnRunning || !this.deps.holdsLock() || !this.active()) return null;
    const p = this.deps.paths();
    if (readOr(p.diary).includes(REPORT_MARK)) return null;
    try {
      const file = p.obligations ?? obligationsPath(dirOf(p.runState));
      const fold = foldObligations(readOr(file));
      const due = dueOrOverdueObligations(fold.obligations, date);
      if (due.length === 0) return null;
      const marker = p.obligationsMarker ?? obligationMarkerPath(dirOf(p.runState), date);
      if (existsSync(marker)) return null;
      writeFileSync(marker, `${date}\n`);
      this.obligationsFailed = false;
      return obligationDuePrompt(due, "/run-day");
    } catch (err) {
      if (!this.obligationsFailed) {
        this.deps.friction("tool_error", `obligations check failed: ${err instanceof Error ? err.message : String(err)}`, "daily-obligations");
      }
      this.obligationsFailed = true;
      return null;
    }
  }

  /**
   * Called on the 30 s tick, between turns: one prompt per date when a parked item's check date
   * has arrived, recorded first in <date>.runstate (mod/waits.ts).
   */
  checkRechecks(turnRunning: boolean, date: string): string | null {
    if (turnRunning || !this.deps.holdsLock() || !this.active()) return null;
    const p = this.deps.paths();
    if (readOr(p.diary).includes(REPORT_MARK)) return null;
    try {
      const runs = parseRunState(readOr(p.runState));
      const closed = closedRunKeys(readOr(p.diary), runs);
      const due = recheckDue(runs.filter(r => !closed.has(r.key.toLowerCase())), date);
      if (due.length === 0) return null;
      if (existsSync(p.recheckMarker)) return null;
      writeFileSync(p.recheckMarker, `${date}\n`);
      this.recheckFailed = false;
      return recheckPrompt(due);
    } catch (err) {
      if (!this.recheckFailed) {
        this.deps.friction("tool_error", `recheck check failed: ${err instanceof Error ? err.message : String(err)}`, "daily-recheck");
      }
      this.recheckFailed = true;
      return null;
    }
  }

  /**
   * Called on the 30 s tick, between turns. In v2 the queue decides: stranded actionable /
   * reconcile work wakes with a bounded per-revision and daily budget, while valid waits stay
   * quiet. v1 keeps the 10-minute one-shot Keep busy nudge (mod/busy.ts).
   */
  checkBusy(now: number, a: { turnRunning: boolean; userWrote: boolean }): string | null {
    const p = this.deps.paths();
    if (this.deps.v2?.() && this.deps.reconciliation && this.deps.holdsLock() && this.active() &&
      !readOr(p.diary).includes(REPORT_MARK) && !a.turnRunning) {
      this.ensureSeen();
      const q = this.deps.reconciliation();
      const needsReconcile = q.pendingActions.some(d => d.kind === "reconcile" || d.reason !== "dispatch next");
      if (!q.pauseAll && q.pendingActions.length && (needsReconcile || q.free > 0 || q.occupied === 0)) {
        if (q.revision !== this.closure.revision) this.closure = { ...this.closure, revision: q.revision, attempts: 0 };
        if (this.closure.attempts < 3 && this.closure.total < 12 && now >= this.closure.next) {
          this.closure = { revision: q.revision, attempts: this.closure.attempts + 1, total: this.closure.total + 1, next: now + 600_000 };
          this.saveSeen();
          const last = this.closure.attempts === 3 || this.closure.total === 12;
          const text = `[daily-idle] Plan reconciliation ${this.closure.attempts}/3 (${this.closure.total}/12 today): ` +
            q.pendingActions.map(d => `${d.key}: ${d.reason}`).join("; ") +
            ". Complete actionable work or record a real reason and trigger; waiting is not done. Never auto-dismiss or defer." +
            (last ? " Nudge budget exhausted: explicitly report stranded items and the exact blocker; they remain unresolved in daily_queue." : "");
          if (last) this.deps.notify("run-day: unresolved plan items remain; reconciliation nudge budget exhausted", "warning");
          return text;
        }
      }
      // Queue reconciliation replaces the one-shot busy nudge, including valid waits.
      return null;
    }
    const out = this.active() ? outstanding(parseRunState(readOr(p.runState))).length : 0;
    this.busyNudged = nextNudged(this.busyNudged, { outstanding: out, userWrote: a.userWrote });
    this.busyAgentAt = nextAgentAt(this.busyAgentAt, now, out);
    const dayRunning = this.active() && !readOr(p.diary).includes(REPORT_MARK);
    const state = {
      isOwner: this.deps.holdsLock(),
      dayRunning,
      now,
      lastAgentAt: this.busyAgentAt,
      outstanding: out,
      agentsRunning: a.turnRunning ? 1 : 0,
      nudged: this.busyNudged,
    };
    let unchanged = false;
    if (this.deps.v2?.() && state.isOwner && dayRunning && !a.turnRunning) {
      const snapshot = JSON.stringify([extractBlock(readOr(p.diary)), readOr(p.runState)]);
      unchanged = snapshot === this.lastIdle;
      this.lastIdle = snapshot;
    } else this.lastIdle = undefined;
    if (!shouldNudgeBusy(state)) return null;
    if (unchanged && !a.userWrote && !messageFiles(this.deps.listInbox()).length && this.deps.idle?.()) {
      const fold = foldObligations(readOr(p.obligations ?? obligationsPath(dirOf(p.runState))));
      if (!fold.malformed && !dueOrOverdueObligations(fold.obligations, p.today).length) {
        this.deps.suppressed?.();
        this.busyAgentAt = now;
        return null;
      }
    }
    this.busyNudged = true;
    this.busyAgentAt = now;
    return PI_BUSY_PROMPT;
  }

  /** What the day runs with (mod/update.ts): written when the watcher starts. */
  recordPlaybook(print: string): void {
    writeFileSync(this.deps.paths().playbook, `${print}\n`);
    this.updateSent = false;
  }

  /**
   * Called on the 30 s tick with the playbook's print as it is on disk: true once when it differs
   * from the recorded one, in the watching session while the day runs (the caller runs /daily-update).
   */
  checkUpdate(print: string): boolean {
    const p = this.deps.paths();
    const dayRunning = this.active() && !readOr(p.diary).includes(REPORT_MARK);
    const recorded = parsePrint(existsSync(p.playbook) ? readFileSync(p.playbook, "utf8") : null);
    if (this.updateSent || !shouldResume({ isOwner: this.deps.holdsLock(), dayRunning, recorded, current: print })) return false;
    this.updateSent = true;
    return true;
  }

  /** True when it sent an `inbox: N new` packet. */
  checkInbox(): boolean {
    if (!this.active()) return false;
    this.ensureSeen();
    const { fresh, state } = nextInbox(this.deps.listInbox(), this.seen);
    this.seen = state.seen;
    this.saveSeen();
    if (fresh.length > 0) {
      const messages = fresh.map((name) => {
        try {
          return { name, content: this.deps.readInbox?.(name) ?? "" };
        } catch {
          return { name, content: "" };
        }
      });
      this.deps.wake(inboxPacket(messages));
    }
    return fresh.length > 0;
  }
}

type Holder = { pid: number; session: string };

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function watchHolder(path: string): Holder | undefined {
  try {
    const held = JSON.parse(readFileSync(path, "utf8"));
    if (!Number.isSafeInteger(held?.pid) || held.pid <= 0 || typeof held.session !== "string" || !held.session) throw new Error("Invalid watch.lock");
    return held;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Take the watch lock; returns why not, or null when this session holds it now. */
export function acquireLock(path: string, me: Holder): string | null {
  try {
    const held = watchHolder(path);
    if (held?.pid === me.pid && held.session === me.session) return null;
    if (held && alive(held.pid)) return `pi session ${held.session} (pid ${held.pid}) is already watching this day`;
    if (held) rmSync(path);
    writeFileSync(path, `${JSON.stringify({ ...me, started: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
    return null;
  } catch (error) { return String(error); }
}

export function releaseLock(path: string, pid: number, session?: string): void {
  try {
    const held = watchHolder(path);
    if (held?.pid === pid && (!session || held.session === session)) rmSync(path, { force: true });
  } catch {
    // nothing to release
  }
}

#!/usr/bin/env node
// Plain-node wrapper for one subagent run: spawns the child `pi` (no shell,
// no detach — one kill(-pgid) reaches both of us), tees its JSONL events and
// stderr into the agent dir, and on close writes result.md then exit.json.
// Usage: node run.mjs <agentDir>. Reads meta.json for argv/cwd; the pi
// binary comes from PI_SUB_PI_BIN (default "pi").

import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";

import { childLedger } from "./ledger.ts";
import { LineBuffer, TerminalReport } from "./events.ts";
import { fallbackArgv, FALLBACK_MODEL, QuotaFailureTracker, recoveryArgv } from "./fallback.ts";
import { atomicWrite, validOwnerSession } from "./state.ts";

const dir = process.argv[2];
if (!dir) {
  process.stderr.write("usage: node run.mjs <agentDir>\n");
  process.exit(1);
}
let meta;
try {
  meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
} catch {
  atomicWrite(join(dir, "result.md"), "");
  const exit = { code: null, signal: null, ended_at: new Date().toISOString(), how: "failed", reason: "error", error: "Invalid or missing meta.json" };
  atomicWrite(join(dir, "exit.json"), `${JSON.stringify(exit, null, 2)}\n`);
  process.exit(1);
}

function completionOwner() {
  try {
    const latest = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    if (latest && validOwnerSession(latest.owner_session)) return latest.owner_session;
  } catch {
    // Fall back to the meta snapshot loaded at launch.
  }
  return meta && validOwnerSession(meta.owner_session) ? meta.owner_session : undefined;
}

const piBin = process.env.PI_SUB_PI_BIN ?? "pi";
let out;
const err = openSync(join(dir, "stderr.log"), "w");
const stopPath = join(dir, "stop-request.json");

// events.jsonl keeps one record per real step, never the streaming deltas:
// message_update carries every text/thinking chunk (45 MB for one agent),
// while message_end already has the assembled text, which is all result.md
// and the live activity need. Everything else is teed verbatim, line by line.
const usage = process.argv[4] && childLedger({ date: process.argv[3], segment: process.argv[4] }, meta.id, meta.role);

let eventsBytes = 0;

function ranTool(event) {
  if (event.type === "tool_execution_start" || event.type === "tool_execution_end") return true;
  const m = event.message;
  if (event.type !== "message_end" || m?.role !== "assistant") return false;
  return m.stopReason === "toolUse" ||
    (Array.isArray(m.content) && m.content.some((p) => p && typeof p === "object" && p.type === "toolCall"));
}

function writeEvent(line, terminal, quota, attempt) {
  try {
    const event = JSON.parse(line);
    if (event && typeof event === "object") {
      if (event.type === "message_update") return;
      terminal.push(event);
      quota.push(event);
      usage?.event(event);
      if (ranTool(event)) attempt.ranTools = true;
    }
  } catch {
    // Not parseable, so not known to be a delta: keep it exactly as it came.
  }
  eventsBytes += writeSync(out, `${line}\n`);
}

// A SIGTERM to the process group reaches the child too; we forward nothing
// extra and stay alive so the close handler below can still record the exit.

// Exactly one terminal record: the 'error' path (pi missing, bad cwd) marks
// the run ended, so the 'close' that Node still fires (code -2) cannot write
// a second, conflicting exit.json.
let ended = false;

function startChild() {
  usage?.start();
  let childEnded = false;
  const terminal = new TerminalReport();
  const quota = new QuotaFailureTracker();
  const lines = new LineBuffer();
  const attempt = { ranTools: false, startOffset: eventsBytes };
  const child = spawn(piBin, meta.argv.slice(1), {
    cwd: meta.cwd,
    stdio: ["ignore", "pipe", err],
  });
  // Created after the child exists so a poller never thinks the run started
  // before the child it is about to signal is alive.
  if (out === undefined) {
    out = openSync(join(dir, "events.jsonl"), "w");
    eventsBytes = 0;
    attempt.startOffset = 0;
  }

  child.stdout.setEncoding("utf8");
  // A stream error here (the child never came up) must not be unhandled: the
  // 'error'/'close' handlers below still write result.md and exit.json.
  child.stdout.on("error", () => {});
  child.stdout.on("data", (chunk) => {
    for (const line of lines.push(chunk)) writeEvent(line, terminal, quota, attempt);
  });

  child.on("error", (err) => {
    if (ended || childEnded) return;
    childEnded = true;
    ended = true;
    usage?.finish("failed");
    // result.md first, then exit.json last: its presence is what pollers
    // treat as "the run ended", so the agent never looks running forever.
    atomicWrite(join(dir, "result.md"), "");
    const owner = completionOwner();
    const exit = { code: null, signal: null, ended_at: new Date().toISOString(), how: "failed", reason: "error", error: `Cannot start pi (${err.code ?? "unknown"})`, ...(owner ? { owner_session: owner } : {}) };
    atomicWrite(join(dir, "exit.json"), `${JSON.stringify(exit, null, 2)}\n`);
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    if (ended || childEnded) return;
    childEnded = true;
    // A last record without its LF still belongs to the run.
    for (const line of lines.flush()) writeEvent(line, terminal, quota, attempt);
    const report = terminal.result();
    let current = meta;
    try {
      current = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) ?? meta;
    } catch {
      // Keep the launch snapshot when meta.json cannot be re-read.
    }
    const baseModel = typeof current.model === "string"
      ? current.model.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "")
      : "";
    if (
      !existsSync(stopPath) &&
      !signal &&
      report.reason === "error" &&
      baseModel !== FALLBACK_MODEL &&
      quota.failure
    ) {
      const prior = {
        ranTools: attempt.ranTools,
        path: resolve(dir, "events.jsonl"),
        start: attempt.startOffset,
        end: eventsBytes,
      };
      const baseArgv = Array.isArray(current.argv) ? current.argv : meta.argv;
      meta = {
        ...current,
        model: FALLBACK_MODEL,
        fallback_from: current.model,
        argv: recoveryArgv(fallbackArgv(baseArgv), prior),
      };
      atomicWrite(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
      usage?.finish("fallback");
      startChild();
      return;
    }
    ended = true;
    atomicWrite(join(dir, "result.md"), report.text);
    let how = "failed";
    let by;
    let reason;
    if (existsSync(stopPath)) {
      how = "stopped";
      by = readStopBy(stopPath);
    } else if (signal) {
      reason = "interrupted";
    } else if (code !== 0) {
      reason = "error";
    } else if (report.reason) {
      reason = report.reason;
    } else {
      how = "done";
    }
    const owner = completionOwner();
    const exit = { code, signal, ended_at: new Date().toISOString(), how, by, reason, ...(owner ? { owner_session: owner } : {}) };
    usage?.finish(how);
    // exit.json goes last: its presence is what pollers treat as "the run ended".
    atomicWrite(join(dir, "exit.json"), `${JSON.stringify(exit, null, 2)}\n`);
    process.exit(how === "failed" ? code || 1 : code ?? 1);
  });
}

process.on("SIGTERM", () => {});
startChild();

// A malformed or half-written stop request must not keep exit.json from
// being written: fall back to how "stopped" with no by.
function readStopBy(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8")).by;
  } catch {
    return undefined;
  }
}

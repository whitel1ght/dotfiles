import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import {
  isDelivered,
  markDelivered,
  readExit,
  readMeta,
  stateDir,
  VANISHED_EXIT,
  writeMeta,
  type Exit,
  type Meta,
} from "./state.ts";
import {
  addSleep,
  checkLimits,
  confirmPersistedWakes,
  deliverPending,
  DeliveryTracker,
  flagText,
  formatDur,
  hasFullResultReceipt,
  idleText,
  ownsPid,
  parseSubagentResultDetails,
  parseWakeDetails,
  recordWrapperVanished,
  stop,
  WAKE_CUSTOM_TYPE,
  wakeMessage,
  wakeText,
  Watcher,
  type WakeDetails,
} from "./runtime.ts";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "pi-sub-runtime-"));
  process.env.PI_SUB_STATE_DIR = join(root, "pi-sub");
  return root;
}

function cleanup(root: string) {
  rmSync(root, { recursive: true, force: true });
  delete process.env.PI_SUB_STATE_DIR;
}

function meta(overrides: Partial<Meta> = {}): Meta {
  return {
    id: "20261014-101500-00aa",
    role: "worker",
    model: "prov/model",
    label: "implement runtime",
    task: "Task 5",
    cwd: "/tmp/worktree",
    skills: [],
    extras: [],
    pid: 1111,
    pgid: 1111,
    started_at: "2026-10-14T10:00:00Z",
    owner_session: "sess-a",
    owner_pid: 2222,
    idle_minutes: 10,
    max_minutes: 60,
    argv: ["pi", "-p", "do it"],
    ...overrides,
  };
}

function writeExit(id: string, exit: Exit) {
  writeFileSync(join(stateDir(), id, "exit.json"), JSON.stringify(exit));
}

function writeStderr(id: string, text: string) {
  writeFileSync(join(stateDir(), id, "stderr.log"), text);
}

function persistedWake(text: string, details: WakeDetails | undefined) {
  return { type: "custom_message", customType: WAKE_CUSTOM_TYPE, content: text, details };
}

type SentWake = { text: string; details: WakeDetails | undefined };

/** Append one byte so events.jsonl's mtime becomes "the last event". */
function touchEvents(id: string) {
  writeFileSync(join(stateDir(), id, "events.jsonl"), `{"type":"message_end"}\n`, { flag: "a" });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(what: string, ok: () => boolean, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ok()) return;
    await sleep(40);
  }
  assert.ok(ok(), `timed out waiting for ${what}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM";
  }
}

/** A `node -e` sleeper in its own process group, tagged as our agent. */
function spawnSleeper(id: string, ignoreTerm = false, seconds = 60, readyFile?: string) {
  const script = ignoreTerm
    ? `process.on("SIGTERM", () => {});${readyFile ? ` require("fs").writeFileSync(${JSON.stringify(readyFile)}, "1");` : ""} setInterval(() => {}, ${seconds * 1000});`
    : `setTimeout(() => {}, ${seconds * 1000});`;
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PI_SUB_ID: id },
  });
  child.unref();
  return child;
}

test("historical agents require one snapshot per sweep and recovery", async () => {
  const root = sandbox();
  const original = fs.readdirSync;
  let scans = 0;
  try {
    for (let i = 0; i < 120; i++) {
      const m = meta({ id: `history-${String(i).padStart(3, "0")}` });
      writeMeta(m);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
      if (i < 119) markDelivered(m.id);
    }
    fs.readdirSync = ((...args: any[]) => { scans++; return (original as any)(...args); }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    const watcher = new Watcher("sess-a", () => {}, () => {}, { ps: () => "" });
    const start = performance.now();
    await (watcher as any).sweep();
    for (let i = 0; i < 1000; i++) assert.equal(watcher.activeChildren, 0);
    const sweepMs = performance.now() - start;
    const sweepScans = scans;
    markDelivered("history-119");
    rmSync(join(stateDir(), "history-119", "delivered"));
    scans = 0;
    const recoveryStart = performance.now();
    deliverPending("sess-a", () => {});
    const recoveryMs = performance.now() - recoveryStart;
    console.log(`historical 120: sweep ${sweepScans} scans ${sweepMs.toFixed(1)}ms; recovery ${scans} scans ${recoveryMs.toFixed(1)}ms`);
    assert.equal(sweepScans, 1);
    assert.equal(scans, 1);
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
    cleanup(root);
  }
});

test("Watcher shares lastEventAt and delivered reads within a sweep, never across sweeps", async () => {
  const root = sandbox();
  const origStat = fs.statSync;
  const origExists = fs.existsSync;
  const eventStats: Record<string, number> = {};
  const deliveredChecks: Record<string, number> = {};
  try {
    const ids = ["run", "idl", "ext", "del"];
    const base = new Date().toISOString();
    const running = meta({ id: "run", pid: process.pid, pgid: process.pid, started_at: base, idle_minutes: 0, max_minutes: 60 });
    const idle = meta({ id: "idl", pid: process.pid, pgid: process.pid, started_at: base, idle_minutes: 0.001, max_minutes: 60 });
    const exited = meta({ id: "ext", started_at: base, idle_minutes: 0 });
    const done = meta({ id: "del", started_at: base, idle_minutes: 0 });
    for (const m of [running, idle, exited, done]) writeMeta(m);
    for (const id of ["run", "idl", "ext"]) touchEvents(id);
    writeExit("ext", { code: 0, signal: null, ended_at: base, how: "done" });
    writeExit("del", { code: 0, signal: null, ended_at: base, how: "done" });
    markDelivered("del");

    fs.statSync = ((path: any, ...rest: any[]) => {
      const text = String(path);
      if (text.endsWith("/events.jsonl")) {
        const id = text.split("/").slice(-2)[0]!;
        eventStats[id] = (eventStats[id] ?? 0) + 1;
      }
      return (origStat as any)(path, ...rest);
    }) as typeof fs.statSync;
    fs.existsSync = ((path: any) => {
      const text = String(path);
      if (text.endsWith("/delivered")) {
        const id = text.split("/").slice(-2)[0]!;
        deliveredChecks[id] = (deliveredChecks[id] ?? 0) + 1;
      }
      return (origExists as any)(path);
    }) as typeof fs.existsSync;
    syncBuiltinESMExports();

    const sent: SentWake[] = [];
    const now = Date.now() + 10_000;
    const watcher = new Watcher("sess-a", () => {}, (text, details) => sent.push({ text, details }), {
      pollMs: 3_600_000,
      now: () => now,
      ps: () => ids.map((id) => `PI_SUB_ID=${id}`).join(" "),
    });
    try {
      await (watcher as any).sweep();
      assert.deepEqual(eventStats, { run: 1, idl: 1, ext: 1 });
      assert.deepEqual(deliveredChecks, { run: 1, idl: 1, ext: 1, del: 1 });
      assert.equal(sent.length, 2, "one idle notice and one completion wake");

      await (watcher as any).sweep();
      assert.deepEqual(eventStats, { run: 2, idl: 2, ext: 2 });
      assert.deepEqual(deliveredChecks, { run: 2, idl: 2, ext: 2, del: 2 });
      assert.equal(sent.length, 2, "idle notice and in-flight wake are not resent");
    } finally {
      fs.statSync = origStat;
      fs.existsSync = origExists;
      syncBuiltinESMExports();
    }
  } finally {
    fs.statSync = origStat;
    fs.existsSync = origExists;
    syncBuiltinESMExports();
    cleanup(root);
  }
});

test("Watcher aggregate N simultaneous completions: one batched wake vs old one per agent", async () => {
  const root = sandbox();
  const originalReaddir = fs.readdirSync;
  const originalExists = fs.existsSync;
  try {
    const N = 64;
    for (let i = 0; i < N; i++) {
      const id = `20261014-1015${String(i).padStart(2, "0")}-${String(i).padStart(4, "0")}`;
      writeMeta(meta({ id, label: `job-${i}`, started_at: `2026-10-14T10:${String(i).padStart(2, "0")}:00Z` }));
      writeFileSync(join(stateDir(), id, "result.md"), `answer ${i}\n`);
      writeExit(id, { code: 0, signal: null, ended_at: "2026-10-14T11:00:00Z", how: "done" });
    }
    let scans = 0;
    let deliveredReads = 0;
    fs.readdirSync = ((...args: any[]) => {
      scans++;
      return (originalReaddir as any)(...args);
    }) as typeof fs.readdirSync;
    fs.existsSync = ((path: any) => {
      if (String(path).endsWith("/delivered")) deliveredReads++;
      return (originalExists as any)(path);
    }) as typeof fs.existsSync;
    syncBuiltinESMExports();
    const sent: SentWake[] = [];
    const watcher = new Watcher("sess-a", () => {}, (text, details) => sent.push({ text, details }), {
      pollMs: 3_600_000,
      ps: () => "",
    });
    try {
      await (watcher as any).sweep();
      const oldPerAgentWakes = N;
      console.log(
        `Watcher aggregate ${N} simultaneous completions: ${sent.length} wake vs ${oldPerAgentWakes} old per-agent wakes; ` +
          `${scans} scan, ${deliveredReads} delivered reads`,
      );
      assert.equal(sent.length, 1, "same-sweep completions aggregate into one wake");
      assert.equal(sent[0].details?.blocks.length, N);
      assert.equal(scans, 1, "one metadata snapshot for the sweep");
      assert.equal(deliveredReads, N, "one delivered marker read per agent");
      assert.ok(sent.length < oldPerAgentWakes);
    } finally {
      fs.readdirSync = originalReaddir;
      fs.existsSync = originalExists;
      syncBuiltinESMExports();
    }
  } finally {
    fs.readdirSync = originalReaddir;
    fs.existsSync = originalExists;
    syncBuiltinESMExports();
    cleanup(root);
  }
});

test("hasFullResultReceipt rejects missing owners and accepts a supplied ordinal without listing", () => {
  const root = sandbox();
  const original = fs.readdirSync;
  try {
    const m = meta({ id: "20261014-101500-owner" });
    writeMeta(m);
    writeFileSync(join(stateDir(), m.id, "result.md"), "ok\n");
    const x: Exit = { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" };
    const wake = wakeMessage([{ m, x, ordinal: 1 }]);
    const branch = [persistedWake(wake.text, wake.details)];
    let scans = 0;
    fs.readdirSync = ((...args: any[]) => {
      scans++;
      return (original as any)(...args);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    assert.equal(hasFullResultReceipt("sess-a", branch, { ...m, owner_session: "" }, x, "ok\n", 1), false);
    assert.equal(hasFullResultReceipt("sess-a", branch, { ...m, owner_session: undefined as any }, x, "ok\n", 1), false);
    assert.equal(hasFullResultReceipt("", branch, { ...m, owner_session: "" }, x, "ok\n", 1), false);
    assert.equal(hasFullResultReceipt("sess-a", branch, m, x, "ok\n", 1), true);
    assert.equal(scans, 0, "the tool-header ordinal needs no second listing");
    assert.equal(hasFullResultReceipt("sess-a", branch, m, x, "ok\n"), true);
    assert.equal(scans, 1, "the fallback still lists once when no ordinal is supplied");
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
    cleanup(root);
  }
});

test("activeChildren is unknown until swept, counts only owned running agents and resets on scan failure", async () => {
  const root = sandbox();
  try {
    const m = meta({ pid: process.pid, started_at: new Date().toISOString() });
    writeMeta(m);
    writeMeta(meta({ id: "foreign", owner_session: "other" }));
    const watcher = new Watcher("sess-a", () => {}, () => {}, { ps: () => `PI_SUB_ID=${m.id}` });
    assert.equal(watcher.activeChildren, null);
    await (watcher as any).sweep();
    assert.equal(watcher.activeChildren, 1);
    writeExit(m.id, { code: 0, signal: null, ended_at: m.started_at, how: "done" });
    await (watcher as any).sweep();
    assert.equal(watcher.activeChildren, 0);
    process.env.PI_SUB_STATE_DIR = join(stateDir(), m.id, "exit.json");
    await (watcher as any).sweep();
    assert.equal(watcher.activeChildren, null);
  } finally {
    cleanup(root);
  }
});

test("formatDur renders 4m12s style durations", () => {
  assert.equal(formatDur((4 * 60 + 12) * 1000), "4m12s");
  assert.equal(formatDur(3 * 1000), "0m03s");
  assert.equal(formatDur((12 * 60 + 3) * 1000), "12m03s");
  assert.equal(formatDur(((2 * 3600 + 3 * 60 + 4)) * 1000), "2h03m04s");
  assert.equal(formatDur(0), "0m00s");
});

test("wakeText formats done, failed, and stopped", () => {
  const root = sandbox();
  try {
    const m = meta();
    const dir = join(stateDir(), m.id);
    writeMeta(m);
    const paths = `result: ${dir}/result.md   activity: ${dir}/events.jsonl`;
    assert.equal(
      wakeText(m, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" }, 1),
      `[pi-sub] #1 worker (prov/model) done in 4m12s · implement runtime\n${paths}`,
    );
    writeStderr(m.id, "starting\n\nboom happened\n");
    assert.equal(
      wakeText(m, { code: 1, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed" }, 2),
      `[pi-sub] #2 worker (prov/model) failed (exit 1) in 4m12s · implement runtime\nerror: boom happened\n${paths}`,
    );
    assert.equal(
      wakeText(m, { code: null, signal: "SIGTERM", ended_at: "2026-10-14T10:04:12Z", how: "failed" }, 3),
      `[pi-sub] #3 worker (prov/model) failed (exit SIGTERM) in 4m12s · implement runtime\nerror: boom happened\n${paths}`,
    );
    assert.equal(
      wakeText(m, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "stopped", by: "user" }, 1),
      `[pi-sub] #1 worker (prov/model) stopped by user after 4m12s · implement runtime\n${paths}`,
    );
    // The exit's own error text wins over stderr.
    assert.equal(
      wakeText(m, { code: null, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed", error: "wrapper vanished" }, 1),
      `[pi-sub] #1 worker (prov/model) failed (exit unknown) in 4m12s · implement runtime\nerror: wrapper vanished\n${paths}`,
    );
    // No stderr at all: the fallback text carries the reason.
    rmSync(join(dir, "stderr.log"));
    assert.equal(
      wakeText(m, { code: 1, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed" }, 1),
      `[pi-sub] #1 worker (prov/model) failed (exit 1) in 4m12s · implement runtime\nerror: no stderr output\n${paths}`,
    );
    // The stderr line is capped at 200 characters.
    writeStderr(m.id, `${"x".repeat(300)}\n`);
    const failed = wakeText(m, { code: 1, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed" }, 1);
    assert.ok(failed.includes(`error: ${"x".repeat(200)}\n`), failed);
  } finally {
    cleanup(root);
  }
});

test("wakeText notes when a run fell back to another model", () => {
  const root = sandbox();
  try {
    const m = meta({ model: "opencode-go/deepseek-v4.1-flash", fallback_from: "prov/model" });
    writeMeta(m);
    const dir = join(stateDir(), m.id);
    assert.equal(
      wakeText(m, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" }, 1),
      `[pi-sub] #1 worker (opencode-go/deepseek-v4.1-flash, fallback from prov/model) done in 4m12s · implement runtime\nresult: ${dir}/result.md   activity: ${dir}/events.jsonl`,
    );
  } finally {
    cleanup(root);
  }
});

test("wakeText carries the last lines of result.md, capped at 2500 chars", () => {
  const root = sandbox();
  try {
    const m = meta();
    const dir = join(stateDir(), m.id);
    writeMeta(m);
    const exit: Exit = { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" };
    const paths = `result: ${dir}/result.md   activity: ${dir}/events.jsonl`;
    // Only the last 30 lines ride along.
    const hundred = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(dir, "result.md"), `${hundred.join("\n")}\n`);
    assert.equal(
      wakeText(m, exit, 1),
      `[pi-sub] #1 worker (prov/model) done in 4m12s · implement runtime\n` +
        `${hundred.slice(70).join("\n")}\n${paths}`,
    );
    // A long tail is cut to 2500 chars and says so.
    writeFileSync(join(dir, "result.md"), "y".repeat(5000));
    const cut = wakeText(m, exit, 1);
    const body = cut.slice(cut.indexOf("\n") + 1, cut.indexOf(`\n${paths}`));
    assert.ok(cut.includes("… (truncated)"), cut);
    assert.equal(body.length, 2500);
    assert.equal(body, `${"y".repeat(2500 - "\n… (truncated)".length)}\n… (truncated)`);
    // The failure keeps its error line, the tail follows it.
    writeFileSync(join(dir, "result.md"), "the answer\n");
    assert.equal(
      wakeText(m, { code: 1, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed", error: "boom" }, 1),
      `[pi-sub] #1 worker (prov/model) failed (exit 1) in 4m12s · implement runtime\nerror: boom\nthe answer\n${paths}`,
    );
  } finally {
    cleanup(root);
  }
});

test("flagText and idleText formats", () => {
  const root = sandbox();
  try {
    const m = meta();
    const dir = join(stateDir(), m.id);
    assert.equal(
      flagText(m, 3, "look at line 40", Date.parse("2026-10-14T10:04:40Z")),
      `[pi-sub flag] user flagged #3 worker (prov/model, running 4m40s): "look at line 40" — activity: ${dir}/events.jsonl`,
    );
    assert.equal(
      idleText(m, 3, 10),
      `[pi-sub idle] #3 worker quiet for 10m · activity: ${dir}/events.jsonl`,
    );
    // flagText defaults `now` to the real clock (elapsed varies with it).
    assert.match(
      flagText(m, 1, "note"),
      /\[pi-sub flag\] user flagged #1 worker \(prov\/model, running [^)]+\): "note"/,
    );
  } finally {
    cleanup(root);
  }
});

test("checkLimits: idle from last event, timeout from started_at, once per quiet spell", () => {
  const root = sandbox();
  try {
    const now = Date.parse("2026-10-14T10:15:00Z");
    const m = meta(); // idle 10 min, max 60 min, started 10:00
    const started = Date.parse(m.started_at);

    // Quiet for 11 minutes: idle, not timed out.
    assert.deepEqual(checkLimits(m, now - 11 * 60_000, now), { idle: true, timeout: false });
    // Quiet for only 5 minutes: not idle.
    assert.deepEqual(checkLimits(m, now - 5 * 60_000, now), { idle: false, timeout: false });
    // Already flagged this quiet spell (flag came after the last event): stays quiet.
    assert.equal(checkLimits(m, now - 11 * 60_000, now, now - 1 * 60_000).idle, false);
    // A new event arrived after the flag: re-armed.
    assert.equal(checkLimits(m, now - 11 * 60_000, now, now - 12 * 60_000).idle, true);

    // 61 minutes since started_at: timeout, measured from started_at.
    const over = meta({ started_at: new Date(now - 61 * 60_000).toISOString() });
    assert.deepEqual(checkLimits(over, now - 5 * 60_000, now), { idle: false, timeout: true });
    // Idle 0 / max 0 disable both checks.
    assert.deepEqual(checkLimits(meta({ idle_minutes: 0, max_minutes: 0 }), now - 24 * 60 * 60_000, now), { idle: false, timeout: false });
    void started;
  } finally {
    cleanup(root);
  }
});

test("ownsPid matches PI_SUB_ID in the ps environment", () => {
  const root = sandbox();
  try {
    const ps = (out: string) => () => out;
    const line = `node -e sleeper PI_SUB_ID=20261014-101500-00aa PI_SUBAGENT=1 PATH=/bin`;
    assert.equal(ownsPid(1111, "20261014-101500-00aa", ps(line)), true);
    assert.equal(ownsPid(1111, "20261014-101500-00bb", ps(line)), false);
    // A dead process prints nothing.
    assert.equal(ownsPid(1111, "20261014-101500-00aa", ps("")), false);
    // A similarly-named variable must not match.
    assert.equal(ownsPid(1111, "abc", ps(`sh -c FOO_PI_SUB_ID=abc XPI_SUB_ID=abc`)), false);
  } finally {
    cleanup(root);
  }
});

test("ownsPid against a real process on this machine", async () => {
  const root = sandbox();
  let child: ReturnType<typeof spawnSleeper> | undefined;
  try {
    child = spawnSleeper("20261014-101500-real1");
    await waitFor("sleeper to be alive", () => isAlive(child!.pid!));
    assert.equal(ownsPid(child.pid!, "20261014-101500-real1"), true);
    assert.equal(ownsPid(child.pid!, "20261014-101500-other"), false);
    // A plain process without the marker is never ours.
    const plain = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
    await waitFor("plain sleeper to be alive", () => isAlive(plain.pid!));
    assert.equal(ownsPid(plain.pid!, "20261014-101500-real1"), false);
    plain.kill("SIGKILL");
    await waitFor("plain sleeper to die", () => !isAlive(plain.pid!));
  } finally {
    if (child?.pid) process.kill(child.pid, "SIGKILL");
    cleanup(root);
  }
});

test("recovery delivers a zero-exit failure without echoing stderr", () => {
  const root = sandbox();
  try {
    const m = meta({ id: "20261014-101500-01aa" });
    writeMeta(m);
    writeFileSync(join(stateDir(), m.id, "stderr.log"), "private provider diagnostic");
    writeExit(m.id, { code: 0, signal: null, ended_at: m.started_at, how: "failed", reason: "interrupted" });
    const sent: SentWake[] = [];
    deliverPending("sess-a", (s, details) => sent.push({ text: s, details }));
    assert.match(sent[0].text, /failed \(no usable final report\).*\nerror: interrupted/);
    assert.doesNotMatch(sent[0].text, /private|exit 0/);
    assert.ok(!isDelivered(m.id));
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [m.id]);
    assert.ok(isDelivered(m.id));
  } finally {
    cleanup(root);
  }
});

test("deliverPending: queued wake is not delivered until persisted, and repeats in flight are suppressed", () => {
  const root = sandbox();
  try {
    const m = meta({ id: "20261014-101500-01aa" });
    writeMeta(m);
    writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    const sent: SentWake[] = [];
    const delivered = deliverPending("sess-a", (t, details) => sent.push({ text: t, details }));
    assert.equal(sent.length, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0], sent[0].text);
    // Enqueue only: no marker until the branch has the persisted message.
    assert.ok(!isDelivered(m.id));
    // A second recovery/sweep while the wake is in flight sends nothing.
    assert.deepEqual(deliverPending("sess-a", (t, details) => sent.push({ text: t, details })), []);
    assert.equal(sent.length, 1);
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [m.id]);
    assert.ok(isDelivered(m.id));
    assert.deepEqual(deliverPending("sess-a", (t, details) => sent.push({ text: t, details })), []);
    assert.equal(sent.length, 1);
  } finally {
    cleanup(root);
  }
});

test("deliverPending: several exits queued in order, oldest first, in one wake", () => {
  const root = sandbox();
  try {
    for (const id of ["20261014-101500-01aa", "20261014-101500-02bb", "20261014-101500-03cc"]) {
      writeMeta(meta({ id }));
      writeExit(id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    }
    const sent: string[] = [];
    const delivered = deliverPending("sess-a", (t) => sent.push(t));
    assert.equal(sent.length, 1);
    assert.equal(delivered.length, 1);
    assert.equal(sent[0], delivered[0]);
    assert.match(sent[0], /^\[pi-sub\] 3 subagents finished:/);
    // Blocks are in started_at order and each names its own agent.
    assert.deepEqual(
      [...sent[0].matchAll(/\[pi-sub\] #(\d)/g)].map((x) => x[1]),
      ["1", "2", "3"],
    );
    for (const id of ["01aa", "02bb", "03cc"]) assert.ok(sent[0].includes(id), `${id} is listed`);
    assert.equal(
      sent[0].indexOf("01aa") < sent[0].indexOf("02bb") && sent[0].indexOf("02bb") < sent[0].indexOf("03cc"),
      true,
    );
  } finally {
    cleanup(root);
  }
});

test("deliverPending: three pending exits are exactly one sendMessage call", () => {
  const root = sandbox();
  try {
    const ids = ["20261014-101500-01aa", "20261014-101500-02bb", "20261014-101500-03cc"];
    ids.forEach((id, i) => {
      writeMeta(meta({ id, label: `job ${i + 1}` }));
      writeExit(id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
      writeFileSync(join(stateDir(), id, "result.md"), `answer from job ${i + 1}\n`);
    });
    let calls = 0;
    const sent: SentWake[] = [];
    deliverPending("sess-a", (t, details) => {
      calls++;
      sent.push({ text: t, details });
    });
    assert.equal(calls, 1, "three finishes cost one wake");
    for (const n of [1, 2, 3]) {
      assert.ok(sent[0].text.includes(`#${n} worker`), `#${n} is listed`);
      assert.ok(sent[0].text.includes(`job ${n}`), `job ${n} label is listed`);
      assert.ok(sent[0].text.includes(`answer from job ${n}`), `job ${n} result tail is listed`);
    }
    for (const id of ids) assert.ok(!isDelivered(id));
    // Nothing is pending while in flight; after persistence all three ack.
    assert.deepEqual(deliverPending("sess-a", (t, details) => sent.push({ text: t, details })), []);
    assert.equal(calls, 1);
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]).sort(), [...ids].sort());
    for (const id of ids) assert.ok(isDelivered(id));
  } finally {
    cleanup(root);
  }
});

test("Watcher batches same-sweep completions in recovery format with metadata and acks each", async () => {
  const root = sandbox();
  try {
    const done = meta({ id: "20261014-101500-01aa", label: "one" });
    const failed = meta({
      id: "20261014-101500-02bb", label: "two", started_at: "2026-10-14T10:01:00Z",
      model: "opencode-go/deepseek-v4.1-flash", fallback_from: "prov/model",
    });
    for (const m of [done, failed]) {
      writeMeta(m);
      writeFileSync(join(stateDir(), m.id, "result.md"), `answer ${m.id}\n`);
    }
    writeExit(done.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    writeExit(failed.id, { code: 1, signal: null, ended_at: "2026-10-14T10:05:00Z", how: "failed", error: "boom" });
    const sent: SentWake[] = [];
    const watcher = new Watcher("sess-a", () => {}, (text, details) => sent.push({ text, details }), {
      pollMs: 3_600_000, ps: () => "",
    });
    await (watcher as any).sweep();
    assert.equal(sent.length, 1, "same-sweep completions use one batch wake");
    assert.match(sent[0].text, /^\[pi-sub\] 2 subagents finished:/);
    assert.match(sent[0].text, /#1 worker \(prov\/model\) done .* · one/);
    assert.match(sent[0].text, /#2 worker \(opencode-go\/deepseek-v4\.1-flash, fallback from prov\/model\) failed .* · two\nerror: boom/);
    assert.ok(!isDelivered(done.id) && !isDelivered(failed.id), "enqueue is not delivery");
    const details = parseWakeDetails(sent[0].details);
    assert.equal(details?.version, 2);
    assert.equal(details?.blocks.length, 2);
    const blocks = details!.blocks as any[];
    assert.deepEqual(blocks.map((b) => [b.id, b.role, b.status, b.model, b.label]), [
      [done.id, "worker", "done", "prov/model", "one"],
      [failed.id, "worker", "failed", "opencode-go/deepseek-v4.1-flash", "two"],
    ]);
    assert.deepEqual(blocks.map((b) => sent[0].text.slice(b.start, b.end)), [
      wakeText(done, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" }, 1),
      wakeText(failed, { code: 1, signal: null, ended_at: "2026-10-14T10:05:00Z", how: "failed", error: "boom" }, 2),
    ]);
    await (watcher as any).sweep();
    assert.equal(sent.length, 1, "in-flight batch is not resent");
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]).sort(), [done.id, failed.id].sort());
    assert.ok(isDelivered(done.id) && isDelivered(failed.id));
  } finally {
    cleanup(root);
  }
});

test("Watcher keeps idle notices distinct from batched completion wakes", async () => {
  const root = sandbox();
  try {
    const idle = meta({ id: "20261014-101500-01aa", pid: 4194304, pgid: 4194304, idle_minutes: 0.001, started_at: new Date().toISOString() });
    const done = meta({ id: "20261014-101500-02bb", started_at: "2026-10-14T10:01:00Z" });
    for (const m of [idle, done]) writeMeta(m);
    writeFileSync(join(stateDir(), idle.id, "events.jsonl"), "{}\n");
    writeExit(done.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    const sent: SentWake[] = [];
    const watcher = new Watcher("sess-a", () => {}, (text, details) => sent.push({ text, details }), {
      pollMs: 3_600_000, ps: () => `PI_SUB_ID=${idle.id}`, now: () => Date.parse(idle.started_at) + 5000,
    });
    await (watcher as any).sweep();
    assert.equal(sent.length, 2);
    assert.match(sent[0].text, /^\[pi-sub idle\]/);
    assert.equal(sent[0].details, undefined, "idle notice carries no completion details");
    assert.match(sent[1].text, /^\[pi-sub\] #\d+ worker .* done/);
    assert.equal(sent[1].details?.version, 2);
    assert.equal(sent[1].details?.blocks.length, 1);
  } finally {
    cleanup(root);
  }
});

test("redacted v2 blocks keep ack identity but no completion authority", () => {
  const base = { id: "job1", ended_at: "2026-10-14T10:04:12Z", start: 0, end: 12 };
  const withAuthority = { ...base, redacted: true, role: "worker", status: "done", model: "prov/model", label: "advice:ecfx-11" };
  const parsed = parseWakeDetails({ version: 2, blocks: [withAuthority] });
  assert.deepEqual(parsed, { version: 2, blocks: [{ ...base, redacted: true }] });
  assert.equal(parseWakeDetails({ version: 2, blocks: [{ ...base, status: "done" }] }), undefined, "complete blocks require all fields");
});

test("deliverPending ordinals follow started_at, not id order", () => {
  const root = sandbox();
  try {
    const later = meta({ id: "20261014-101500-01aa", started_at: "2026-10-14T10:02:00Z" });
    const earlier = meta({ id: "20261014-101500-02bb", started_at: "2026-10-14T10:01:00Z" });
    for (const m of [later, earlier]) {
      writeMeta(m);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    }
    const sent: string[] = [];
    deliverPending("sess-a", (t) => sent.push(t));
    assert.equal(sent.length, 1);
    assert.match(sent[0], /#1 worker[\s\S]*02bb/);
    assert.match(sent[0], /#2 worker[\s\S]*01aa/);
    assert.ok(sent[0].indexOf("02bb") < sent[0].indexOf("01aa"), "the earlier-started agent is #1");
  } finally {
    cleanup(root);
  }
});

test("snapshot numbering includes delivered and newly adopted agents; failed sends retry", async () => {
  const root = sandbox();
  try {
    const old = meta({ id: "z-old", started_at: "2026-10-14T09:00:00Z" });
    const adopted = meta({ id: "b-adopted", owner_session: "other" });
    const pending = meta({ id: "a-pending" });
    for (const m of [old, adopted, pending]) {
      writeMeta(m);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    }
    markDelivered(old.id);
    const sent: SentWake[] = [];
    let fail = true;
    const watcher = new Watcher("sess-a", () => {}, (text, details) => {
      if (fail) { fail = false; throw new Error("retry"); }
      sent.push({ text, details });
    });
    await (watcher as any).sweep();
    assert.equal(isDelivered(pending.id), false);
    writeMeta({ ...adopted, owner_session: "sess-a" });
    await (watcher as any).sweep();
    assert.match(sent[0].text, /#2 worker/);
    assert.match(sent[1].text, /#3 worker/);
    assert.ok(!isDelivered(pending.id));
    assert.ok(!isDelivered(adopted.id));
    await (watcher as any).sweep();
    assert.equal(sent.length, 2, "later sweeps do not resend in-flight wakes");
    assert.deepEqual(
      confirmPersistedWakes("sess-a", sent.map((s) => persistedWake(s.text, s.details))).sort(),
      [pending.id, adopted.id].sort(),
    );
    assert.ok(isDelivered(pending.id));
    assert.ok(isDelivered(adopted.id));
  } finally {
    cleanup(root);
  }
});

test("deliverPending skips other owners, running agents, and the delivered", () => {
  const root = sandbox();
  try {
    const foreign = meta({ id: "20261014-101500-01aa", owner_session: "sess-b" });
    const running = meta({ id: "20261014-101500-02bb" });
    const done = meta({ id: "20261014-101500-03cc" });
    for (const m of [foreign, running, done]) writeMeta(m);
    writeExit(foreign.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    writeExit(done.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    markDelivered(done.id);
    const sent: string[] = [];
    assert.deepEqual(deliverPending("sess-a", (t) => sent.push(t)), []);
    assert.equal(sent.length, 0);
  } finally {
    cleanup(root);
  }
});

test("deliverPending reads getBranch only when an exit is pending", () => {
  const root = sandbox();
  try {
    const delivery = new DeliveryTracker();
    let reads = 0;
    const getBranch = () => {
      reads++;
      return [];
    };
    const sent: SentWake[] = [];
    const send = (text: string, details?: WakeDetails) => sent.push({ text, details });
    // No agents at all.
    assert.deepEqual(deliverPending("sess-a", send, { delivery, getBranch }), []);
    const foreign = meta({ id: "20261014-101500-01aa", owner_session: "sess-b" });
    const running = meta({ id: "20261014-101500-02bb" });
    const done = meta({ id: "20261014-101500-03cc" });
    for (const m of [foreign, running, done]) writeMeta(m);
    writeExit(foreign.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    writeExit(done.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    markDelivered(done.id);
    assert.deepEqual(deliverPending("sess-a", send, { delivery, getBranch }), []);
    assert.equal(reads, 0);
    assert.equal(sent.length, 0);
    // A real pending exit reads the branch once, to reconcile persisted wakes.
    const pending = meta({ id: "20261014-101500-04dd" });
    writeMeta(pending);
    writeExit(pending.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    assert.equal(deliverPending("sess-a", send, { delivery, getBranch }).length, 1);
    assert.equal(reads, 1);
    assert.equal(sent.length, 1);
  } finally {
    cleanup(root);
  }
});

test("deliverPending retries a synchronous send failure, keeps unconfirmed in flight, and never re-sends once acked", () => {
  const root = sandbox();
  try {
    const first = meta({ id: "20261014-101500-01aa" });
    const second = meta({ id: "20261014-101500-02bb" });
    for (const m of [first, second]) {
      writeMeta(m);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    }
    let calls = 0;
    assert.throws(() =>
      deliverPending("sess-a", () => {
        calls++;
        throw new Error("crash mid-send");
      }),
    );
    assert.equal(calls, 1);
    assert.ok(!isDelivered(first.id));
    assert.ok(!isDelivered(second.id));
    // The retry is one message for both, not yet acked.
    const sent: SentWake[] = [];
    deliverPending("sess-a", (t, details) => sent.push({ text: t, details }));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.includes("01aa") && sent[0].text.includes("02bb"));
    assert.ok(!isDelivered(first.id));
    assert.ok(!isDelivered(second.id));
    assert.deepEqual(deliverPending("sess-a", (t, details) => sent.push({ text: t, details })), []);
    assert.equal(sent.length, 1);
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]).sort(), [first.id, second.id].sort());
    assert.ok(isDelivered(first.id));
    assert.ok(isDelivered(second.id));
    assert.deepEqual(deliverPending("sess-a", (t, details) => sent.push({ text: t, details })), []);
    assert.equal(sent.length, 1);
  } finally {
    cleanup(root);
  }
});

test("wake details are versioned, carry completion identities and content boundaries, and never copy content", () => {
  const root = sandbox();
  try {
    const one = meta({ id: "20261014-101500-01aa", label: "one" });
    const two = meta({ id: "20261014-101500-02bb", label: "two", started_at: "2026-10-14T10:01:00Z" });
    for (const m of [one, two]) {
      writeMeta(m);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
      writeFileSync(join(stateDir(), m.id, "result.md"), `answer ${m.id}\n`);
    }
    const single = wakeMessage([{ m: one, x: readExit(one.id)!, ordinal: 1 }]);
    assert.deepEqual(parseWakeDetails(single.details), single.details);
    assert.deepEqual(single.details, {
      version: 2,
      blocks: [{
        id: one.id, ended_at: "2026-10-14T10:04:12Z", role: "worker", status: "done",
        model: "prov/model", label: "one", start: 0, end: single.text.length,
      }],
    });
    const batchPending = [
      { m: one, x: readExit(one.id)!, ordinal: 1 },
      { m: two, x: readExit(two.id)!, ordinal: 2 },
    ];
    const batch = wakeMessage(batchPending);
    assert.equal(batch.details.version, 2);
    assert.equal(batch.details.blocks.length, 2);
    assert.deepEqual(
      batch.details.blocks.map((b) => [b.id, b.ended_at, batch.text.slice(b.start, b.end)]),
      batchPending.map(({ m, x, ordinal }) => [m.id, x.ended_at, wakeText(m, x, ordinal)]),
    );
    assert.ok(!JSON.stringify(batch.details).includes("answer"));
    assert.equal(parseWakeDetails({ version: 3, blocks: batch.details.blocks }), undefined);
    assert.equal(parseWakeDetails({ version: 2, blocks: [{ ...batch.details.blocks[0], end: -1 }] }), undefined);
    assert.equal(parseWakeDetails({ version: 2, blocks: [{ ...batch.details.blocks[0], start: 99, end: 1 }] }), undefined);
    assert.equal(parseWakeDetails({ version: 2, blocks: [{ ...batch.details.blocks[0], status: "bogus" }] }), undefined);
    assert.equal(parseWakeDetails({ version: 2, blocks: [{ ...batch.details.blocks[0], label: undefined }] }), undefined);
    // Legacy v1 details still parse for compatibility.
    const legacy = batch.details.blocks.map(({ id, ended_at, start, end }) => ({ id, ended_at, start, end }));
    assert.deepEqual(parseWakeDetails({ version: 1, blocks: legacy }), { version: 1, blocks: legacy });
  } finally {
    cleanup(root);
  }
});

test("confirmation matches only pending owned real exits on the current branch", () => {
  const root = sandbox();
  try {
    const mine = meta({ id: "20261014-101500-01aa" });
    const foreign = meta({ id: "20261014-101500-02bb", owner_session: "sess-b" });
    const running = meta({ id: "20261014-101500-03cc" });
    const done = meta({ id: "20261014-101500-04dd" });
    for (const m of [mine, foreign, running, done]) writeMeta(m);
    for (const m of [mine, foreign, done]) {
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    }
    markDelivered(done.id);
    const sent: SentWake[] = [];
    deliverPending("sess-a", (t, details) => sent.push({ text: t, details }), { delivery: new DeliveryTracker() });
    assert.equal(sent.length, 1);
    const block = sent[0].details!.blocks[0];
    const branch = [
      // Stale ended_at, invalid version, bad boundaries, another owner, running, delivered.
      persistedWake(sent[0].text, { version: 1, blocks: [{ ...block, ended_at: "2026-10-14T10:00:00Z" }] }),
      persistedWake(sent[0].text, { version: 3, blocks: [block] }),
      persistedWake("short", { version: 1, blocks: [{ ...block, end: 999 }] }),
      persistedWake(sent[0].text, { version: 1, blocks: [{ ...block, id: foreign.id }] }),
      persistedWake(sent[0].text, { version: 1, blocks: [{ ...block, id: running.id }] }),
      persistedWake(sent[0].text, { version: 1, blocks: [{ ...block, id: done.id }] }),
      { type: "custom", customType: WAKE_CUSTOM_TYPE, data: sent[0].details },
      { type: "custom_message", customType: "other", content: sent[0].text, details: sent[0].details },
    ];
    assert.deepEqual(confirmPersistedWakes("sess-a", branch), []);
    assert.ok(!isDelivered(mine.id));
    assert.deepEqual(confirmPersistedWakes("sess-a", [...branch, persistedWake(sent[0].text, sent[0].details)]), [mine.id]);
    assert.ok(isDelivered(mine.id));
    // Already delivered/foreign/running entries were untouched.
    assert.ok(isDelivered(done.id));
    assert.ok(!isDelivered(foreign.id));
    assert.ok(!isDelivered(running.id));
  } finally {
    cleanup(root);
  }
});

test("DeliveryTracker release after a cleared queue allows a later sweep to recover", async () => {
  const root = sandbox();
  try {
    const m = meta({ id: "20261014-101500-01aa", pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    const delivery = new DeliveryTracker();
    const sent: SentWake[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t, details) => sent.push({ text: t, details }), {
      delivery,
      ps: () => "",
      now: () => Date.parse("2026-10-14T10:05:00Z"),
    });
    await (watcher as any).sweep();
    assert.equal(sent.length, 1);
    await (watcher as any).sweep();
    assert.equal(sent.length, 1, "no per-sweep resend while in flight");
    delivery.release("sess-a");
    await (watcher as any).sweep();
    assert.equal(sent.length, 2, "released unconfirmed wake is sent again");
    await (watcher as any).sweep();
    assert.equal(sent.length, 2);
  } finally {
    cleanup(root);
  }
});

test("DeliveryTracker forget can target one completion time without clearing others", () => {
  const delivery = new DeliveryTracker();
  delivery.add("sess-a", [
    { id: "one", ended_at: "2026-10-14T10:00:00Z" },
    { id: "one", ended_at: "2026-10-14T10:01:00Z" },
    { id: "two", ended_at: "2026-10-14T10:00:00Z" },
  ]);
  delivery.forget("sess-a", "one", "2026-10-14T10:00:00Z");
  assert.equal(delivery.has("sess-a", "one", "2026-10-14T10:00:00Z"), false);
  assert.equal(delivery.has("sess-a", "one", "2026-10-14T10:01:00Z"), true);
  assert.equal(delivery.has("sess-a", "two", "2026-10-14T10:00:00Z"), true);
});

test("subagent result details reject malformed/redacted authority and running terminal flags", () => {
  const good = { version: 1, id: "job1", terminal: true, status: "done", ended_at: "2026-10-14T10:04:12Z", complete: true, acknowledged: false };
  assert.deepEqual(parseSubagentResultDetails(good), good);
  assert.deepEqual(parseSubagentResultDetails({ version: 1, id: "job1", terminal: false, status: "running", complete: false, acknowledged: false }),
    { version: 1, id: "job1", terminal: false, status: "running", complete: false, acknowledged: false });
  assert.equal(parseSubagentResultDetails({ version: 2, blocks: [{ id: "job1", ended_at: "2026-10-14T10:04:12Z", redacted: true, start: 0, end: 4 }] }), undefined);
  assert.equal(parseSubagentResultDetails({ ...good, status: "running" }), undefined);
  assert.equal(parseSubagentResultDetails({ ...good, ended_at: "nope" }), undefined);
  assert.equal(parseSubagentResultDetails({ ...good, terminal: false, complete: true }), undefined);
  assert.equal(parseSubagentResultDetails({ ...good, complete: false, acknowledged: true }), undefined);
  assert.equal(parseSubagentResultDetails({ ...good, status: "failed", complete: false, acknowledged: true }), undefined);
  assert.equal(parseSubagentResultDetails({ ...good, id: "../bad" }), undefined);
});

test("stop refuses a pid that is not our agent", async () => {
  const root = sandbox();
  try {
    const m = meta({ pid: 4242 });
    writeMeta(m);
    await assert.rejects(
      stop(m.id, "user", { ps: () => "node -e sleeper PI_SUB_ID=not-ours" }),
      (err: Error) => {
        assert.match(err.message, /^pi-sub: pid 4242 is not agent 20261014-101500-00aa; not signalling$/);
        return true;
      },
    );
    // Refused before anything was written or signalled.
    assert.ok(!existsSync(join(stateDir(), m.id, "stop-request.json")));
  } finally {
    cleanup(root);
  }
});

test("stop signals the process group and waits for it to die", async () => {
  const root = sandbox();
  let child: ReturnType<typeof spawnSleeper> | undefined;
  try {
    const m = meta({ pid: 0, pgid: 0 });
    writeMeta(m);
    child = spawnSleeper(m.id);
    m.pid = child.pid!;
    m.pgid = child.pid!;
    writeMeta(m);
    await stop(m.id, "user", { graceMs: 1000 });
    const req = JSON.parse(readFileSync(join(stateDir(), m.id, "stop-request.json"), "utf8"));
    assert.equal(req.by, "user");
    assert.ok(typeof req.at === "string");
    await waitFor("sleeper to die", () => !isAlive(child!.pid!));
  } finally {
    if (child?.pid && isAlive(child.pid)) process.kill(-child.pid, "SIGKILL");
    cleanup(root);
  }
});

test("stop escalates to SIGKILL after the grace period", async () => {
  const root = sandbox();
  let child: ReturnType<typeof spawnSleeper> | undefined;
  try {
    const m = meta({ id: "20261014-101500-kill1", pid: 0, pgid: 0 });
    writeMeta(m);
    // Ignores SIGTERM (handler installed — we wait for its readiness file):
    // only the SIGKILL after the grace period can end it.
    const ready = join(root, "ready");
    child = spawnSleeper(m.id, true, 60, ready);
    m.pid = child.pid!;
    m.pgid = child.pid!;
    writeMeta(m);
    await waitFor("sleeper ready", () => existsSync(ready));
    const t0 = Date.now();
    await stop(m.id, "user", { graceMs: 300 });
    assert.ok(Date.now() - t0 >= 250, "stop should wait out the grace period");
    await waitFor("sleeper to die by SIGKILL", () => !isAlive(child!.pid!));
  } finally {
    if (child?.pid && isAlive(child.pid)) process.kill(-child.pid, "SIGKILL");
    cleanup(root);
  }
});

test("Watcher delivers an exit that appears while it runs", async () => {
  const root = sandbox();
  try {
    const m = meta({ pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    touchEvents(m.id);
    const sent: SentWake[] = [];
    let changes = 0;
    const watcher = new Watcher("sess-a", () => changes++, (t, details) => sent.push({ text: t, details }), {
      pollMs: 40,
      ps: () => `node -e sleeper PI_SUB_ID=${m.id}`,
      graceMs: 200,
    });
    try {
      watcher.start();
      watcher.start(); // idempotent
      await sleep(80);
      assert.equal(sent.length, 0);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
      await waitFor("delivery", () => sent.length === 1);
      assert.equal(
        sent[0].text,
        `[pi-sub] #1 worker (prov/model) done in 4m12s · implement runtime\n` +
          `result: ${join(stateDir(), m.id, "result.md")}   activity: ${join(stateDir(), m.id, "events.jsonl")}`,
      );
      assert.ok(!isDelivered(m.id));
      await sleep(120);
      assert.equal(sent.length, 1, "in-flight wake is not resent on sweeps");
      assert.ok(changes > 0, "onChange fired");
      assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [m.id]);
      assert.ok(isDelivered(m.id));
    } finally {
      watcher.stop();
    }
    // After stop() no watcher, timer, or poller is left: nothing more arrives.
    writeMeta(meta({ id: "20261014-101500-02bb", pid: 4194304, pgid: 4194304 }));
    writeExit("20261014-101500-02bb", { code: 0, signal: null, ended_at: "2026-10-14T10:05:00Z", how: "done" });
    await sleep(150);
    assert.equal(sent.length, 1);
  } finally {
    cleanup(root);
  }
});

test("Watcher flags an idle agent once per quiet spell, re-arming on a new event", async () => {
  const root = sandbox();
  try {
    // idle_minutes is fractional here (0.01 = 0.6 s) so the test runs fast;
    // started_at is the real clock so the 60-minute cap never fires mid-test.
    const m = meta({ idle_minutes: 0.01, started_at: new Date().toISOString(), pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    touchEvents(m.id);
    const sent: string[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t) => sent.push(t), {
      pollMs: 40,
      ps: () => `node -e sleeper PI_SUB_ID=${m.id}`,
      graceMs: 200,
    });
    try {
      watcher.start();
      await waitFor("first idle flag", () => sent.length === 1);
      assert.equal(
        sent[0],
        `[pi-sub idle] #1 worker quiet for 0m · activity: ${join(stateDir(), m.id, "events.jsonl")}`,
      );
      // Still quiet: no second flag for the same quiet spell.
      await sleep(700);
      assert.equal(sent.length, 1);
      // A new event re-arms the flag...
      touchEvents(m.id);
      await waitFor("re-armed idle flag", () => sent.length === 2);
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("checkLimits: time asleep does not count toward the hard timeout", () => {
  const now = Date.parse("2026-10-14T11:30:00Z");
  const base = { started_at: "2026-10-14T10:00:00Z", max_minutes: 60, idle_minutes: 0 };
  assert.equal(checkLimits(meta({ ...base, asleep_ms: 45 * 60_000 }), now, now).timeout, false);
  assert.equal(checkLimits(meta(base), now, now).timeout, true);
});

test("addSleep adds to an existing asleep_ms", () => {
  assert.equal(addSleep(meta(), 5 * 60_000).asleep_ms, 5 * 60_000);
  assert.equal(addSleep(meta({ asleep_ms: 1000 }), 2000).asleep_ms, 3000);
});

test("Watcher adds a sweep gap over 60s to a running agent's asleep_ms and does not time it out", async () => {
  const root = sandbox();
  try {
    let t = Date.parse("2026-10-14T10:20:00Z");
    // Started 20 min before the first sweep; 45 min later it is 65 min old on
    // the wall clock, over the 60-minute cap, but 45 of those were asleep.
    const m = meta({ started_at: "2026-10-14T10:00:00Z", max_minutes: 60, idle_minutes: 0, pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    touchEvents(m.id);
    const watcher = new Watcher("sess-a", () => {}, () => {}, {
      pollMs: 3_600_000,
      ps: () => `node -e sleeper PI_SUB_ID=${m.id}`,
      graceMs: 200,
      now: () => t,
    });
    const sweep = () => (watcher as any).sweep();
    await sweep(); // first sweep: no gap counted
    assert.equal(readMeta(m.id)?.asleep_ms, undefined);
    t += 30_000;
    await sweep(); // short gap: not sleep
    assert.equal(readMeta(m.id)?.asleep_ms, undefined);
    t += 45 * 60_000;
    await sweep();
    assert.equal(readMeta(m.id)?.asleep_ms, 45 * 60_000);
    assert.equal(existsSync(join(stateDir(), m.id, "stop-request.json")), false);
  } finally {
    cleanup(root);
  }
});

test("Watcher stops an agent that ran past max_minutes (from started_at)", async () => {
  const root = sandbox();
  try {
    // Started 10 minutes ago with a 5-minute cap: over on the first sweep.
    const m = meta({
      max_minutes: 5,
      started_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      pid: 4194304,
      pgid: 4194304,
    });
    writeMeta(m);
    touchEvents(m.id);
    const watcher = new Watcher("sess-a", () => {}, () => {}, {
      pollMs: 40,
      ps: () => `node -e sleeper PI_SUB_ID=${m.id}`,
      graceMs: 200,
    });
    try {
      watcher.start();
      await waitFor("stop request", () => existsSync(join(stateDir(), m.id, "stop-request.json")));
      const req = JSON.parse(readFileSync(join(stateDir(), m.id, "stop-request.json"), "utf8"));
      assert.equal(req.by, "timeout");
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher treats a vanished wrapper as ended and delivers the failure", async () => {
  const root = sandbox();
  try {
    // SIGKILL'd wrapper: no exit.json and the pid is not ours any more.
    const m = meta({ pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    const sent: SentWake[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t, details) => sent.push({ text: t, details }), {
      pollMs: 40,
      ps: () => "",
      graceMs: 200,
      now: () => Date.parse("2026-10-14T10:04:12Z"),
    });
    try {
      watcher.start();
      await waitFor("vanish exit", () => readExit(m.id) !== undefined);
      const exit = readExit(m.id)!;
      assert.equal(exit.how, "failed");
      assert.equal(exit.code, null);
      assert.equal(exit.signal, null);
      assert.equal(exit.error, "wrapper vanished");
      assert.ok(!Number.isNaN(Date.parse(exit.ended_at)), "ended_at is a valid timestamp");
      await waitFor("vanish delivery", () => sent.length === 1);
      assert.equal(
        sent[0].text,
        `[pi-sub] #1 worker (prov/model) failed (exit unknown) in 4m12s · implement runtime\n` +
          `error: wrapper vanished\n` +
          `result: ${join(stateDir(), m.id, "result.md")}   activity: ${join(stateDir(), m.id, "events.jsonl")}`,
      );
      assert.ok(!isDelivered(m.id));
      assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [m.id]);
      assert.ok(isDelivered(m.id));
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher re-reads a real exit that lands during a failed PID check", async () => {
  const root = sandbox();
  try {
    const m = meta({ pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    const real: Exit = { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" };
    const sent: SentWake[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t, details) => sent.push({ text: t, details }), {
      ps: () => {
        writeExit(m.id, real);
        return "";
      },
      now: () => Date.parse("2026-10-14T10:05:00Z"),
    });
    await (watcher as any).sweep();
    assert.deepEqual(readExit(m.id), real);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /done in 4m12s/);
    assert.ok(!isDelivered(m.id));
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [m.id]);
    assert.ok(isDelivered(m.id));
  } finally {
    cleanup(root);
  }
});

test("recordWrapperVanished keeps an existing valid exit", () => {
  const root = sandbox();
  try {
    const m = meta();
    writeMeta(m);
    const real: Exit = { code: 7, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed", reason: "error" };
    writeExit(m.id, real);
    assert.deepEqual(recordWrapperVanished(m.id, new Date("2026-10-14T10:05:00Z")), real);
    assert.deepEqual(readExit(m.id), real);
  } finally {
    cleanup(root);
  }
});

test("recordWrapperVanished never replaces a valid exit published during publication", () => {
  const root = sandbox();
  try {
    const m = meta();
    writeMeta(m);
    const valid: Exit = { code: 42, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed", reason: "error" };
    const original = fs.linkSync;
    let injected = false;
    (fs as any).linkSync = (...args: any[]) => {
      if (!injected) {
        injected = true;
        writeExit(m.id, valid);
      }
      return (original as any)(...args);
    };
    syncBuiltinESMExports();
    try {
      const got = recordWrapperVanished(m.id, new Date("2026-10-14T10:05:00Z"));
      assert.equal(injected, true);
      assert.deepEqual(got, valid);
      assert.deepEqual(readExit(m.id), valid);
    } finally {
      (fs as any).linkSync = original;
      syncBuiltinESMExports();
    }
  } finally {
    cleanup(root);
  }
});

test("recordWrapperVanished keeps a malformed exit and publishes a separate fallback", () => {
  const root = sandbox();
  try {
    const m = meta();
    writeMeta(m);
    const dir = join(stateDir(), m.id);
    const bad = `{"how":"done","cod`;
    writeFileSync(join(dir, "exit.json"), bad);
    const got = recordWrapperVanished(m.id, new Date("2026-10-14T10:05:00Z"));
    assert.equal(got.how, "failed");
    assert.equal(got.reason, "interrupted");
    assert.equal(got.error, "wrapper vanished");
    assert.equal(readFileSync(join(dir, "exit.json"), "utf8"), bad);
    assert.deepEqual(readExit(m.id), got);
    assert.ok(existsSync(join(dir, VANISHED_EXIT)));
    const leftovers = readdirSync(dir).filter((f) => /\.(tmp|bad)$/.test(f));
    assert.deepEqual(leftovers, []);
  } finally {
    cleanup(root);
  }
});

test("recordWrapperVanished lets a valid exit beat a malformed one during publication", () => {
  const root = sandbox();
  try {
    const m = meta();
    writeMeta(m);
    const dir = join(stateDir(), m.id);
    writeFileSync(join(dir, "exit.json"), `{"how":"done","cod`);
    const valid: Exit = { code: 42, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "failed", reason: "error" };
    const original = fs.linkSync;
    let injected = false;
    (fs as any).linkSync = (...args: any[]) => {
      if (!injected) {
        injected = true;
        writeExit(m.id, valid);
      }
      return (original as any)(...args);
    };
    syncBuiltinESMExports();
    try {
      const got = recordWrapperVanished(m.id, new Date("2026-10-14T10:05:00Z"));
      assert.equal(injected, true);
      assert.deepEqual(got, valid);
      assert.deepEqual(readExit(m.id), valid);
      assert.equal(existsSync(join(dir, VANISHED_EXIT)), false);
    } finally {
      (fs as any).linkSync = original;
      syncBuiltinESMExports();
    }
  } finally {
    cleanup(root);
  }
});

test("recordWrapperVanished never overwrites a raced vanished fallback", () => {
  const root = sandbox();
  try {
    const m = meta();
    writeMeta(m);
    const dir = join(stateDir(), m.id);
    writeFileSync(join(dir, "exit.json"), `{"how":"done","cod`);
    const competitor: Exit = { code: null, signal: null, ended_at: "2026-10-14T10:04:00Z", how: "failed", reason: "interrupted", error: "wrapper vanished" };
    const original = fs.linkSync;
    let injected = false;
    (fs as any).linkSync = (...args: any[]) => {
      if (String(args[1]).endsWith(VANISHED_EXIT) && !injected) {
        injected = true;
        writeFileSync(String(args[1]), JSON.stringify(competitor));
      }
      return (original as any)(...args);
    };
    syncBuiltinESMExports();
    try {
      const got = recordWrapperVanished(m.id, new Date("2026-10-14T10:05:00Z"));
      assert.equal(injected, true);
      assert.deepEqual(got, competitor);
      assert.deepEqual(readExit(m.id), competitor);
    } finally {
      (fs as any).linkSync = original;
      syncBuiltinESMExports();
    }
  } finally {
    cleanup(root);
  }
});

test("recordWrapperVanished does not fall back on a transient exit.json read error", () => {
  const root = sandbox();
  try {
    const m = meta();
    writeMeta(m);
    const dir = join(stateDir(), m.id);
    const bad = `{"how":"done","cod`;
    writeFileSync(join(dir, "exit.json"), bad);
    const original = fs.readFileSync;
    (fs as any).readFileSync = (...args: any[]) => {
      if (String(args[0]).endsWith("exit.json")) {
        const err: any = new Error("transient read failure");
        err.code = "EIO";
        throw err;
      }
      return (original as any)(...args);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => recordWrapperVanished(m.id, new Date("2026-10-14T10:05:00Z")), /cannot confirm malformed exit\.json/);
      assert.equal(existsSync(join(dir, VANISHED_EXIT)), false);
      assert.equal(original(join(dir, "exit.json"), "utf8"), bad);
    } finally {
      (fs as any).readFileSync = original;
      syncBuiltinESMExports();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher reports a vanished publication failure without delivering, then retries", async () => {
  const root = sandbox();
  try {
    const m = meta({ pid: 4194304, pgid: 4194304 });
    writeMeta(m);
    const dir = join(stateDir(), m.id);
    writeFileSync(join(dir, "exit.json"), `{"how":"done","cod`);
    const sent: SentWake[] = [];
    const errors: unknown[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t, details) => sent.push({ text: t, details }), {
      ps: () => "",
      onError: (e) => errors.push(e),
      now: () => Date.parse("2026-10-14T10:04:12Z"),
    });
    const original = fs.linkSync;
    let failed = false;
    (fs as any).linkSync = (...args: any[]) => {
      if (String(args[1]).endsWith(VANISHED_EXIT) && !failed) {
        failed = true;
        const err: any = new Error("disk full");
        err.code = "ENOSPC";
        throw err;
      }
      return (original as any)(...args);
    };
    syncBuiltinESMExports();
    try {
      await (watcher as any).sweep();
    } finally {
      (fs as any).linkSync = original;
      syncBuiltinESMExports();
    }
    assert.equal(failed, true);
    assert.equal(errors.length, 1);
    assert.equal(sent.length, 0);
    assert.equal(isDelivered(m.id), false);
    assert.equal(readExit(m.id), undefined);
    await (watcher as any).sweep();
    assert.equal(sent.length, 1);
    assert.ok(!isDelivered(m.id));
    assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [m.id]);
    assert.ok(isDelivered(m.id));
    assert.equal(readExit(m.id)?.error, "wrapper vanished");
    assert.ok(existsSync(join(dir, VANISHED_EXIT)));
  } finally {
    cleanup(root);
  }
});

test("Watcher ignores other sessions' agents", async () => {
  const root = sandbox();
  try {
    const foreign = meta({ id: "20261014-101500-01aa", owner_session: "sess-b" });
    writeMeta(foreign);
    writeExit(foreign.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    const sent: string[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t) => sent.push(t), {
      pollMs: 40,
      ps: () => "",
      graceMs: 200,
    });
    try {
      watcher.start();
      await sleep(150);
      assert.equal(sent.length, 0);
      assert.ok(!isDelivered(foreign.id));
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher: a corrupt meta.json or truncated exit.json never stops delivery of the good agent", async () => {
  const root = sandbox();
  try {
    const good = meta({ id: "20261014-101500-01aa", pid: 4194304, pgid: 4194304 });
    const brokenMeta = meta({ id: "20261014-101500-02bb", pid: 4194305, pgid: 4194305 });
    const truncated = meta({ id: "20261014-101500-03cc", pid: 4194306, pgid: 4194306, idle_minutes: 0, max_minutes: 0 });
    for (const m of [good, brokenMeta, truncated]) writeMeta(m);
    // Half-written meta.json: listAgents must skip this dir, not throw.
    writeFileSync(join(stateDir(), brokenMeta.id, "meta.json"), "{ half-written");
    writeExit(good.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    // Half-written exit.json: not an exit, so the agent is still "running".
    writeFileSync(join(stateDir(), truncated.id, "exit.json"), `{"how":"done","cod`);
    touchEvents(truncated.id);
    const pidToId = new Map<number, string>([
      [good.pid, good.id],
      [brokenMeta.pid, brokenMeta.id],
      [truncated.pid, truncated.id],
    ]);
    const sent: SentWake[] = [];
    const errors: unknown[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t, details) => sent.push({ text: t, details }), {
      pollMs: 40,
      ps: (pid) => `node -e sleeper PI_SUB_ID=${pidToId.get(pid) ?? "none"}`,
      graceMs: 200,
      onError: (e) => errors.push(e),
    });
    try {
      watcher.start();
      await waitFor("good agent wake", () => sent.length === 1);
      assert.ok(!isDelivered(good.id));
      assert.ok(sent[0].text.includes("01aa"));
      assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [good.id]);
      assert.ok(isDelivered(good.id));
      // The truncated exit is not an exit and the agent stays undelivered.
      assert.ok(!isDelivered(truncated.id));
      // The corrupt dir never threw: watching stayed alive for the good agent.
      assert.deepEqual(errors, []);
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher: a throwing send for agent A still delivers agent B", async () => {
  const root = sandbox();
  try {
    const a = meta({ id: "20261014-101500-01aa", pid: 4194304, pgid: 4194304 });
    const b = meta({ id: "20261014-101500-02bb", pid: 4194305, pgid: 4194305 });
    for (const m of [a, b]) {
      writeMeta(m);
      writeExit(m.id, { code: 0, signal: null, ended_at: "2026-10-14T10:04:12Z", how: "done" });
    }
    const sent: SentWake[] = [];
    const errors: unknown[] = [];
    const watcher = new Watcher("sess-a", () => {}, (t, details) => {
      if (t.includes("01aa")) throw new Error("send channel broken");
      sent.push({ text: t, details });
    }, {
      pollMs: 40,
      ps: () => "",
      graceMs: 200,
      onError: (e) => errors.push(e),
    });
    try {
      watcher.start();
      await waitFor("agent B wake", () => sent.length === 1);
      assert.ok(sent[0].text.includes("02bb"));
      assert.ok(!isDelivered(b.id));
      assert.deepEqual(confirmPersistedWakes("sess-a", [persistedWake(sent[0].text, sent[0].details)]), [b.id]);
      assert.ok(isDelivered(b.id));
      // A's send failed before its in-flight record, so it stays pending and
      // the failure was reported instead of killing the sweep.
      assert.ok(!isDelivered(a.id));
      assert.ok(errors.length >= 1);
      assert.match(String(errors[0]), /send channel broken/);
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher does not re-enter the timeout stop while one is in flight", async () => {
  const root = sandbox();
  let child: ReturnType<typeof spawnSleeper> | undefined;
  try {
    // Started 5 s ago with a 0.6 s cap: over on the first sweep.
    const m = meta({
      id: "20261014-101500-tmo1",
      pid: 0,
      pgid: 0,
      idle_minutes: 0,
      max_minutes: 0.01,
      started_at: new Date(Date.now() - 5000).toISOString(),
    });
    writeMeta(m);
    touchEvents(m.id);
    // Ignores SIGTERM, so the stop stays in flight through the grace period.
    const ready = join(root, "ready");
    child = spawnSleeper(m.id, true, 60, ready);
    m.pid = child.pid!;
    m.pgid = child.pid!;
    writeMeta(m);
    await waitFor("sleeper ready", () => existsSync(ready));
    let psCalls = 0; // watcher cache probe + one ownership check per stop()
    const watcher = new Watcher("sess-a", () => {}, () => {}, {
      pollMs: 40,
      graceMs: 1200,
      ps: () => {
        psCalls++;
        return `node -e sleeper PI_SUB_ID=${m.id}`;
      },
    });
    try {
      watcher.start();
      await sleep(500);
      // Exactly one cached probe plus one stop: later sweeps must skip the
      // agent until the in-flight stop settles.
      assert.equal(psCalls, 2);
      assert.ok(existsSync(join(stateDir(), m.id, "stop-request.json")));
    } finally {
      watcher.stop();
    }
  } finally {
    if (child?.pid && isAlive(child.pid)) process.kill(-child.pid, "SIGKILL");
    cleanup(root);
  }
});

test("Watcher reports a failing timeout stop to onError", async () => {
  const root = sandbox();
  try {
    const m = meta({
      id: "20261014-101500-err1",
      pid: 4194304,
      pgid: 4194304,
      idle_minutes: 0,
      max_minutes: 5,
      started_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    writeMeta(m);
    touchEvents(m.id);
    const errors: unknown[] = [];
    let psCalls = 0;
    const watcher = new Watcher("sess-a", () => {}, () => {}, {
      pollMs: 40,
      graceMs: 200,
      // The watcher's first (cached) probe says the pid is ours, so it starts
      // a timeout stop; every later probe says it is not, so stop() refuses.
      ps: () => (psCalls++ === 0 ? `node -e sleeper PI_SUB_ID=${m.id}` : ""),
      onError: (e) => errors.push(e),
    });
    try {
      watcher.start();
      await waitFor("stop failure reported", () => errors.length >= 1);
      assert.match(String(errors[0]), /is not agent 20261014-101500-err1/);
    } finally {
      watcher.stop();
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher caches the ps ownership probe for 30 s per live agent", async () => {
  const root = sandbox();
  let child: ReturnType<typeof spawnSleeper> | undefined;
  try {
    const m = meta({ id: "20261014-101500-psc1", pid: 0, pgid: 0, idle_minutes: 0, max_minutes: 0 });
    writeMeta(m);
    child = spawnSleeper(m.id);
    m.pid = child.pid!;
    m.pgid = child.pid!;
    writeMeta(m);
    await waitFor("sleeper alive", () => isAlive(child!.pid!));
    touchEvents(m.id);
    let t = Date.now();
    let psCalls = 0;
    const watcher = new Watcher("sess-a", () => {}, () => {}, {
      pollMs: 40,
      now: () => t,
      ps: () => {
        psCalls++;
        return `node -e sleeper PI_SUB_ID=${m.id}`;
      },
    });
    try {
      watcher.start();
      await sleep(300); // many sweeps, one cached probe
      assert.equal(psCalls, 1);
      // Inside the 30 s window the cached answer is reused.
      t += 29_000;
      await sleep(200);
      assert.equal(psCalls, 1);
      // Past the window the probe runs again.
      t += 2000;
      await sleep(200);
      assert.equal(psCalls, 2);
      // A dead pid is always probed immediately, cache or not.
      process.kill(child.pid!, "SIGKILL");
      await waitFor("sleeper dead", () => !isAlive(child!.pid!));
      await sleep(200);
      assert.ok(psCalls >= 3);
    } finally {
      watcher.stop();
      if (child?.pid && isAlive(child.pid)) process.kill(child.pid, "SIGKILL");
    }
  } finally {
    cleanup(root);
  }
});

test("Watcher prunes per-agent bookkeeping for agents that are no longer listed", async () => {
  const root = sandbox();
  let child: ReturnType<typeof spawnSleeper> | undefined;
  try {
    const m = meta({ id: "20261014-101500-pru1", pid: 0, pgid: 0, idle_minutes: 0, max_minutes: 0 });
    writeMeta(m);
    child = spawnSleeper(m.id);
    m.pid = child.pid!;
    m.pgid = child.pid!;
    writeMeta(m);
    await waitFor("sleeper alive", () => isAlive(child!.pid!));
    touchEvents(m.id);
    let psCalls = 0;
    const watcher = new Watcher("sess-a", () => {}, () => {}, {
      pollMs: 40,
      ps: () => {
        psCalls++;
        return `node -e sleeper PI_SUB_ID=${m.id}`;
      },
    });
    try {
      watcher.start();
      await waitFor("cache primed", () => psCalls === 1);
      // The agent dir disappears (e.g. cleaned up): its map entries are
      // pruned, so a re-listed agent gets a fresh probe, not a stale cache.
      rmSync(join(stateDir(), m.id), { recursive: true, force: true });
      await sleep(150);
      writeMeta(m);
      touchEvents(m.id);
      await waitFor("fresh probe after re-list", () => psCalls === 2);
    } finally {
      watcher.stop();
      if (child?.pid && isAlive(child.pid)) process.kill(child.pid, "SIGKILL");
    }
  } finally {
    cleanup(root);
  }
});

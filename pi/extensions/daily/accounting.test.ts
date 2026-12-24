import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { registerAccounting, snapshot } from "./accounting.ts";

const segment = "12345678-0000-0000-0000-000000000000";
const date = "2026-12-24";

test("passive windows preserve unrounded counters and reset identity despite failed providers", async () => {
  const commands: string[] = [];
  const samples = await snapshot({
    now: () => 0,
    run: async (cmd, args) => {
      commands.push(cmd);
      if (cmd === "qwencloud") return JSON.stringify({ individual: { name: "SECRET", tiers: [
        { usedPct: 0.125, windowType: "monthly", resetAt: 1800000000 }, { usedPct: 2, windowType: "SECRET" }] } });
      if (args.includes("opencode-go")) return "SECRET";
      throw Error("SECRET");
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ usage: { rolling: { percent: 2, resetsAt: 1800000000 } } }) }),
  });
  assert.ok(!commands.includes("claude"));
  assert.deepEqual(samples.map(s => s.windows), [[{ label: "5-hour", used: 2, reset: 1800000000000 }],
    [{ label: "Monthly", used: 0.125, reset: 1800000000000 }], []]);
  assert.doesNotMatch(JSON.stringify(samples), /SECRET/);
});

test("segment bus gates snapshots, schedules reset edges and limits outcomes to active v2", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-usage-"));
  const prior = process.env.RUN_DAY_STATE_DIR;
  process.env.RUN_DAY_STATE_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.RUN_DAY_STATE_DIR; else process.env.RUN_DAY_STATE_DIR = prior;
    rmSync(root, { force: true, recursive: true });
  });
  const path = join(root, "pi-metrics", `${date}.jsonl`);
  const handlers = new Map<string, (data: unknown) => void>();
  const on = (name: string, handler: (data: unknown) => void) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  };
  const send = (name: string, data: unknown) => handlers.get(name)?.(data);
  const event = { segment, date, session: "SECRET", mode: "v2" };
  const reset = Date.now() + 15000;
  let calls = 0;
  const measured = registerAccounting({ on, events: { on } } as never, async () => {
    calls++;
    if (calls === 3) throw Error("SECRET");
    return [{ provider: "opencode", at: Date.now(), windows: [{ label: "5-hour", used: calls, reset }] }];
  });
  send("daily:segment", { ...event, mode: "v1", action: "start" });
  send("daily:outcome", { segment, kind: "verified" });
  assert.equal(existsSync(path), false);
  send("daily:segment", { ...event, action: "start" });
  await measured();
  assert.equal(calls, 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 2);
  send("daily:outcome", { segment, kind: "consult", payload: "SECRET" });
  send("daily:outcome", { segment, kind: "SECRET" });
  send("daily:outcome", { segment: "other", kind: "wake" });
  send("daily:segment", { ...event, action: "resume" });
  await measured();
  send("after_provider_response", { status: 429, headers: { secret: "SECRET" } });
  send("daily:segment", { ...event, action: "end", reason: "rollback" });
  await measured();
  send("daily:outcome", { segment, kind: "dispatch" });
  measured.shutdown();
  const raw = readFileSync(path, "utf8");
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.flatMap(r => r.phase ?? []), ["start", "pre-reset", "resume", "end"]);
  assert.deepEqual(rows.flatMap(r => r.outcome ?? []), ["consult"]);
  assert.ok(rows.some(r => r.limited) && rows.some(r => r.rollback));
  assert.doesNotMatch(raw, /SECRET/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "pi-metrics")).mode & 0o777, 0o700);
});

test("reset edges capture pre-reset and post-reset without crossing segments", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-reset-"));
  const prior = process.env.RUN_DAY_STATE_DIR;
  process.env.RUN_DAY_STATE_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.RUN_DAY_STATE_DIR; else process.env.RUN_DAY_STATE_DIR = prior;
    rmSync(root, { force: true, recursive: true });
  });
  const path = join(root, "pi-metrics", `${date}.jsonl`);
  const handlers = new Map<string, (data: unknown) => void>();
  const on = (name: string, handler: (data: unknown) => void) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  };
  const send = (name: string, data: unknown) => handlers.get(name)?.(data);
  const reset = Date.now() + 1500;
  let calls = 0;
  const measured = registerAccounting({ on, events: { on } } as never, async () => {
    calls++;
    return [{ provider: "opencode", at: Date.now(), windows: [{ label: "5-hour", used: calls, reset }] }];
  });
  send("daily:segment", { segment, date, session: "owner", mode: "v2", action: "start" });
  await measured();
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(path, "utf8").includes('"post-reset"')) break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.flatMap(r => r.phase ?? []), ["start", "pre-reset", "post-reset"]);
  send("daily:segment", { segment, date, session: "owner", mode: "v2", action: "end" });
  await measured();
  assert.equal(calls, 4);
});

test("slow captures serialize so segment boundaries keep start/resume/end order", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-serialize-"));
  const prior = process.env.RUN_DAY_STATE_DIR;
  process.env.RUN_DAY_STATE_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.RUN_DAY_STATE_DIR; else process.env.RUN_DAY_STATE_DIR = prior;
    rmSync(root, { force: true, recursive: true });
  });
  const path = join(root, "pi-metrics", `${date}.jsonl`);
  const handlers = new Map<string, (data: unknown) => void>();
  const on = (name: string, handler: (data: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name); };
  const send = (name: string, data: unknown) => handlers.get(name)?.(data);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const measured = registerAccounting({ on, events: { on } } as never, async () => {
    calls++;
    if (calls === 1) await gate; // first capture is slow; the resume must queue behind it
    return [{ provider: "opencode", at: Date.now(), windows: [] }];
  });
  const ev = (action: string) => ({ segment, date, session: "owner", mode: "v2", action });
  send("daily:segment", ev("start"));
  while (calls === 0) await new Promise(resolve => setImmediate(resolve));
  send("daily:segment", ev("resume"));
  send("daily:segment", ev("end"));
  release();
  await measured();
  measured.shutdown();
  const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.flatMap(r => r.phase ?? []), ["start", "resume", "end"]);
  assert.deepEqual(rows.flatMap(r => r.boundary ?? []), ["start", "resume", "end"]);
  assert.equal(calls, 3);
});

test("shutdown records an interruption boundary and stops listening", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-shutdown-"));
  const prior = process.env.RUN_DAY_STATE_DIR;
  process.env.RUN_DAY_STATE_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.RUN_DAY_STATE_DIR; else process.env.RUN_DAY_STATE_DIR = prior;
    rmSync(root, { force: true, recursive: true });
  });
  const handlers = new Map<string, (data: unknown) => void>();
  const on = (name: string, handler: (data: unknown) => void) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  };
  const measured = registerAccounting({ on, events: { on } } as never, async () => []);
  handlers.get("daily:segment")!({ segment, date, session: "owner", mode: "v2", action: "start" });
  await measured();
  measured.shutdown();
  handlers.get("daily:outcome")?.({ segment, kind: "verified" });
  const raw = readFileSync(join(root, "pi-metrics", `${date}.jsonl`), "utf8");
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.flatMap(r => r.boundary ?? []), ["start", "pause"]);
  assert.deepEqual(rows.flatMap(r => r.outcome ?? []), []);
});

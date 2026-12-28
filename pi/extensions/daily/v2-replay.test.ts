// E integration replay: one v2 day from new plan to end-day close, over the real
// extension harness plus the pure queue/watcher/accounting seams. Offline only:
// temp state, stub models/events, a fake usage collector and a fake session file
// for bin/pi-day-metrics --v2. Hand-counted ledger totals are asserted at the end.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { registerAccounting } from "./accounting.ts";
import { buildPacket } from "./advice.ts";
import daily from "./index.ts";
import { dayControl } from "./mode.ts";
import { v2Defaults } from "./models.ts";
import { reconcileQueue } from "./queue.ts";
import { DayWatcher } from "./watch.ts";

const today = "2026-01-01";
const SECRET = "SECRET_FIXTURE";
const plan = (...lines: string[]) => ["<!-- start-day:start -->", ...lines, "<!-- start-day:end -->"].join("\n");
const row = (key: string, stage = "simple", agent = "-", owner = "main") =>
  `- ${key} | class=auto | agent=${agent} | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=${owner} | stage=${stage}`;
const stateText = (rows: string[], priority = "-") =>
  [`# run-day ${today}`, "max_agents: 2", `priority: ${priority}`, ...rows, "notes:"].join("\n");
const diary0 = plan("- [ ] ECFX-60 gated fix", "- [ ] ECFX-61 simple fix",
  `- [ ] ECFX-62 claude fix ${SECRET}`, "- [ ] ECFX-63 simple fix");
const rows0 = (a60 = "-", a61 = "-", a63 = "-") => [
  row("ecfx-60", "approach", a60), row("ecfx-61", "simple", a61),
  row("ecfx-62", "simple", "-", "external:ECFX-62"), row("ecfx-63", "simple", a63)];

// Same all-handler hub as queue.test: accounting, queue, advice and watcher
// handlers for one event all run, threading replaced messages through.
function handlerHub() {
  const byName = new Map<string, Function[]>();
  const fire = (name: string, event: unknown, ctx?: unknown) => {
    let cur: any = event, result: any;
    for (const fn of byName.get(name) ?? []) {
      const r = fn(cur, ctx);
      if (r?.message) cur = { ...cur, message: r.message };
      if (result === undefined && r !== undefined) result = r;
      if (r?.block || r?.action === "handled") break;
    }
    return result;
  };
  return { handlers: new Proxy({} as Record<string, (e: any, c?: any) => any>,
    { get: (_t, prop) => typeof prop === "string" ? (e: any, c?: any) => fire(prop, e, c) : undefined }),
    add: (name: string, fn: Function) => { byName.set(name, [...(byName.get(name) ?? []), fn]); } };
}

test("v2 integrated replay: plan -> reservation -> dry -> dispatch -> advice -> accounting -> reload/rollback -> end", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-v2-replay-"));
  const old = { ...process.env };
  const env = { HOME: root, DOTFILES_DIR: root, WIKI_DIR: root, PATH: root, DECISIONS_DIR: root,
    RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: root, PI_SUB_STATE_DIR: root };
  Object.assign(process.env, env);
  delete process.env.PI_SUBAGENT;
  mkdirSync(join(root, "diary"), { recursive: true });
  const diaryPath = join(root, "diary", `${today}.md`), statePath = join(root, `${today}.md`);
  writeFileSync(diaryPath, diary0);
  writeFileSync(statePath, stateText(rows0()));
  // Claude reservation: provisional external ownership recorded before dispatch.
  writeFileSync(join(root, `${today}.pre-run.md`),
    stateText([row("ecfx-62", "simple", "-", "external:ECFX-62")]));

  const entries: any[] = [], segments: any[] = [], outcomes: any[] = [], notices: string[] = [];
  const parent = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
  const worker = { provider: "opencode-go", id: "muse-ember-1.1" };
  const qwen = { provider: "qwen-token-plan-individual", id: "qwen4-max" };
  const ctx: any = { sessionManager: { getSessionId: () => "owner", getEntries: () => entries, getBranch: () => entries },
    model: { provider: "x", id: "y" }, scopedModels: [{ model: parent }, { model: worker }, { model: qwen }],
    modelRegistry: { getAvailable: () => [parent, worker, qwen] },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (s: string) => notices.push(s) } };
  const ticketDispatches: string[] = [], plannerLaunches: string[] = [];
  const opened: any[] = [];
  const open = async (reason = "startup") => {
    const hub = handlerHub();
    let watchTool: any; const commands = new Map<string, any>();
    daily({ on: hub.add,
      registerTool(def: any) { if (def.name === "run_day_watch") watchTool = def; },
      registerCommand(name: string, def: any) { commands.set(name, def); }, registerEntryRenderer() {},
      setModel: async (m: any) => { ctx.model = m; return true; }, setThinkingLevel() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
      events: { emit(name: string, data: unknown) {
        if (name === "daily:segment") segments.push(data);
        if (name === "daily:outcome") outcomes.push(data);
      } },
      sendMessage() {}, sendUserMessage() {}, getSessionName: () => undefined, setSessionName() {} } as never);
    const h = hub.handlers;
    await h.session_start({ reason }, ctx);
    const inst = {
      h, close: () => { try { h.session_shutdown?.({}, ctx); } catch { /* already closed */ } },
      input: (text: string, source = "interactive") => h.input({ text, source }, ctx),
      watch: async () => (await watchTool.execute("w", { action: "start" })).content[0].text,
      call: (label: string, role = "worker", model: string = v2Defaults.worker, id = label, task = "brief") => {
        const r = h.tool_call({ toolName: "subagent", toolCallId: id, input: { role, label, model, task } }, ctx);
        if (r === undefined) (role === "planner" ? plannerLaunches : ticketDispatches).push(label);
        return r;
      },
      consult: (question: string, id: string) => inst.call("advice:ecfx-63", "planner", v2Defaults.planner, id,
        buildPacket({ objective: "Fix ECFX-63", question, trigger: "design", failedOptions: ["plan A"] })),
      result: (call: string, id: string) => h.tool_result({ toolName: "subagent", toolCallId: call, input: {}, isError: false, details: { id } }, ctx),
      boot: (action: string, input: Record<string, unknown> = {}) => h.tool_call({ toolName: action, toolCallId: `b-${action}`, input }, ctx),
      advice: (args: string) => commands.get("daily-advice").handler(args, ctx),
      queueSection: () => { const s: any = {}; h.before_agent_start({ systemPromptOptions: { sections: s } }, ctx); return s.daily_queue ?? ""; },
      wake: (label: string, model: string, id: string, extra = "") => ({ message: { role: "custom", customType: "pi-sub",
        content: `[pi-sub] #1 worker (${model}) done in 1m0s · ${label}\n${extra}\nresult: /tmp/${id}/result.md   activity: /tmp/${id}/events.jsonl` } }),
    };
    opened.push(inst);
    return inst;
  };
  t.after(() => {
    for (const inst of opened) inst.close();
    for (const key of [...Object.keys(env), "PI_SUBAGENT"])
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    rmSync(root, { recursive: true, force: true });
  });
  const writeDiary = (text: string) => writeFileSync(diaryPath, text);
  const writeState = (text: string) => writeFileSync(statePath, text);
  const kinds = () => outcomes.map(o => o.kind);
  const slice = (from: number) => kinds().slice(from);

  let a = await open();
  // /run-day --v2 --dry is inert: no claim, marker, segment or watcher.
  assert.deepEqual(await a.input("/run-day --v2 --dry"), { action: "handled" });
  assert.match(notices.at(-1)!, /external \(excluded\): ecfx-62/);
  assert.equal(entries.length, 0);
  assert.ok(!existsSync(join(root, `${today}.owner`)) && !existsSync(join(root, `${today}.pi-mode`)));

  // Trusted selection, go-ahead, watcher. Extension input cannot select a mode.
  assert.deepEqual(await a.input("/run-day --v2", "extension"), { action: "handled" });
  await a.input("/run-day --v2");
  assert.equal(dayControl({ stateDir: root, today }, "owner")?.mode, "v2");
  assert.ok(a.boot("run_day_watch", { action: "start" }).block, "watcher waits for go-ahead");
  await a.input("go ahead");
  assert.match(await a.watch(), /Watching/);
  await a.input("/handoff ECFX-62"); // Claude-owned: excluded, never dispatched or advised
  assert.match(notices.at(-1)!, /excluded/);
  assert.deepEqual(slice(0), [], "excluded handoff is not a transfer/defer outcome");

  // Simultaneous launches at cap 2, exact order; duplicates and over-cap refused.
  assert.match(a.queueSection(), /ECFX-60-approach: next/);
  assert.ok(a.call("ECFX-61").block, "first eligible is the approach investigator");
  assert.equal(a.call("ECFX-60-approach", "researcher", v2Defaults.worker, "call-1"), undefined);
  assert.ok(a.call("ECFX-60-approach", "researcher", v2Defaults.worker, "call-1").block, "duplicate call id");
  assert.equal(a.call("ECFX-61", "worker", v2Defaults.worker, "call-2"), undefined);
  assert.ok(a.call("ECFX-63", "worker", v2Defaults.worker, "call-3").block, "cap reached");
  a.result("call-1", "jobA"); a.result("call-1", "jobA");
  a.result("call-2", "jobB"); a.result("call-2", "jobB");
  assert.deepEqual(slice(0), ["rejected", "rejected", "rejected", "dispatch", "dispatch"], "blocked launches rejected; duplicate callbacks dispatch zero extra");
  assert.deepEqual(ticketDispatches, ["ECFX-60-approach", "ECFX-61"]);

  // Current completion passes; after the diary line changes it is stale, and a
  // stale result lookup is refused without relaunching anything.
  writeState(stateText(rows0("jobA", "jobB")));
  const jobAWake = a.wake("ECFX-60-approach", "opencode-go/muse-ember-1.1", "jobA", `report ${SECRET}`);
  assert.equal(a.h.message_end(jobAWake), undefined);
  writeDiary(diary0.replace("gated fix", "changed fix"));
  assert.doesNotMatch(a.h.message_end(jobAWake).message.content, /result\.md/);
  assert.ok(a.boot("subagent_result", { id: "jobA" }).block);
  assert.deepEqual(slice(5), ["wake", "wake", "stale", "stale"]);
  writeDiary(diary0); // evidence restored before the slot frees

  // Interrupt promotion (pure queue): a running approach holds the slot; once the
  // interrupted agent clears, the same item is promoted back to first eligible.
  const base = { today, diary: diary0, provisional: "", pool: [v2Defaults.worker, v2Defaults.bounded], approved: true };
  assert.deepEqual(reconcileQueue({ ...base, state: stateText(rows0("jobA")), running: [{ id: "jobA", label: "ECFX-60-approach" }] })
    .eligible.map(c => c.label), ["ECFX-61"]);
  assert.equal(reconcileQueue({ ...base, state: stateText(rows0()) }).eligible[0].label, "ECFX-60-approach");

  // Gated/no-op wakes (pure watcher): duplicate event and idle queue are suppressed
  // in v2 — counted as suppressed, with no wake (hence no model turn) sent.
  const wakeRoot = join(root, "wake"); mkdirSync(wakeRoot, { recursive: true });
  const wPaths = { today, diary: join(wakeRoot, "diary"), runState: join(wakeRoot, "run"), seen: join(wakeRoot, "seen"),
    playbook: "", slack: "", recheckMarker: join(wakeRoot, "check") };
  writeFileSync(wPaths.diary, plan("- [ ] ECFX-11 fix"));
  writeFileSync(wPaths.runState, stateText([row("ecfx-11") + " | waiting=approval"]));
  let sentWakes = 0, suppressed = 0;
  const ev = JSON.stringify({ kind: "comment", ticket: "ECFX-11", url: "u", at: "t", summary: "s" });
  const watcher = new DayWatcher({ paths: () => wPaths, v2: () => true, idle: () => true,
    suppressed: () => suppressed++, holdsLock: () => true, listInbox: () => [],
    wake: () => sentWakes++, notify() {}, friction() {}, note() {},
    lidAndGraphics: async () => ({ lid: "", systemstate: "" }),
    changes: async () => ({ code: 0, stdout: ev, stderr: "" }) });
  await watcher.checkEvents(); await watcher.checkEvents();
  assert.equal(sentWakes, 1);
  assert.equal(suppressed, 1, "exact duplicate wake suppressed");
  const idleWatcher = new DayWatcher({ paths: () => wPaths, v2: () => true, idle: () => true,
    suppressed: () => suppressed++, holdsLock: () => true, listInbox: () => [],
    wake: () => sentWakes++, notify() {}, friction() {}, note() {},
    lidAndGraphics: async () => ({ lid: "", systemstate: "" }),
    changes: async () => ({ code: 0, stdout: "", stderr: "" }) });
  assert.equal(idleWatcher.checkBusy(1, { turnRunning: false, userWrote: false }), null);
  assert.equal(idleWatcher.checkBusy(600001, { turnRunning: false, userWrote: false }), null);
  assert.equal(sentWakes, 1, "known no-op idle sends no wake");
  assert.equal(kinds().length, 9, "pure watcher checks emit no live outcomes");

  // Slots free (finished exits on disk), diary reordered with a priority lock:
  // ECFX-63 jumps the queue and dispatches next.
  for (const id of ["jobA", "jobB"]) {
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, "exit.json"),
      JSON.stringify({ code: 0, signal: null, ended_at: new Date().toISOString(), how: "done" }));
  }
  writeDiary(plan("- [ ] ECFX-63 simple fix", "- [ ] ECFX-60 gated fix", "- [ ] ECFX-61 simple fix",
    `- [ ] ECFX-62 claude fix ${SECRET}`));
  // Agents already recorded in the rows above; clearing them with finished exits
  // on disk drops their reservations instead of reconciling them forever.
  writeState(stateText(rows0(), "ecfx-63"));
  assert.equal(a.call("ECFX-63", "worker", v2Defaults.worker, "call-3"), undefined);
  a.result("call-3", "jobC");
  assert.deepEqual(ticketDispatches, ["ECFX-60-approach", "ECFX-61", "ECFX-63"]);
  assert.deepEqual(slice(9), ["dispatch"]);

  // Advice: unarmed launch after agent_end refused, armed planner launch goes stale when
  // evidence changes mid-consultation, and a DeepSeek fallback reply is never planner advice.
  const from = kinds().length;
  a.h.agent_end({ messages: [] }, ctx);
  assert.ok(a.consult("Which design?", "c0").block, "background consultation never launches");
  await a.advice("consult ECFX-62 design Which design?");
  assert.match(notices.at(-1)!, /excluded/);
  await a.advice("consult ECFX-63 design Which design?");
  assert.match(notices.at(-1)!, /armed/);
  assert.equal(a.consult("Which design?", "c1"), undefined);
  assert.ok(a.consult("Which design?", "c1-dup").block, "one in flight per question");
  a.result("c1", "jobQ");
  writeState(stateText(rows0("jobA", "jobB", "jobC"), "ecfx-63"));
  writeDiary(plan("- [ ] ECFX-63 changed fix", "- [ ] ECFX-60 gated fix", "- [ ] ECFX-61 simple fix",
    `- [ ] ECFX-62 claude fix ${SECRET}`));
  const staleAdvice = a.h.message_end(a.wake("advice:ecfx-63", v2Defaults.planner, "jobQ", "recommendation: change it"), ctx);
  assert.doesNotMatch(staleAdvice.message.content, /recommendation/);
  assert.match(staleAdvice.message.content, /stale/);
  await a.advice("consult ECFX-63 conflict Second question?");
  assert.equal(a.consult("Second question?", "c2"), undefined);
  a.result("c2", "jobQ2");
  const fallbackAdvice = a.h.message_end(a.wake("advice:ecfx-63", "opencode-go/deepseek-v4.1-flash", "jobQ2", "recommendation: fallback"), ctx);
  assert.match(fallbackAdvice.message.content, /not configured planner/);
  assert.deepEqual(plannerLaunches, ["advice:ecfx-63", "advice:ecfx-63"]);
  assert.deepEqual(slice(from), ["rejected", "consult", "rejected", "wake", "stale", "consult", "wake", "rejected"]);

  // Hand-counted live ledger for the whole v2 segment.
  const hand = { handoff: 0, dispatch: 3, wake: 4, stale: 3, consult: 2, rejected: 6 };
  const counted = Object.fromEntries(Object.entries(hand).map(([k]) => [k, kinds().filter(x => x === k).length]));
  assert.deepEqual(counted, hand);
  assert.equal(outcomes.length, 18);
  assert.ok(outcomes.every(o => o.segment === segments[0].segment && Object.keys(o).sort().join() === "kind,segment"));
  const segmentId = segments[0].segment as string;

  // Owner reload + resume keeps mode/segment and the recorded reservation
  // (no duplicate dispatch); explicit /run-day --v1 rolls back in place.
  a.close();
  const b = await open("reload");
  assert.equal(dayControl({ stateDir: root, today }, "owner")?.segment, segmentId);
  await b.input("/run-day resume");
  assert.equal(dayControl({ stateDir: root, today }, "owner")?.segment, segmentId);
  assert.ok(b.call("ECFX-63", "worker", v2Defaults.worker, "call-9").block, "recorded jobC still reserved after reload");
  await b.input("/run-day --v1");
  assert.equal(dayControl({ stateDir: root, today }, "owner")?.mode, "v1");
  const lateAdvice = b.h.message_end(b.wake("advice:ecfx-63", v2Defaults.planner, "jobQ9", "recommendation: late"), ctx);
  assert.match(lateAdvice.message.content, /do not apply/);
  assert.equal(kinds().length, 19, "the pre-rollback blocked launch records one rejected; v1 records no further v2 outcomes");
  const ledgerHand = { ...hand, rejected: hand.rejected + 1 };
  b.h.agent_settled(); // settles the rollback reconcile window
  assert.equal(b.call("anything"), undefined, "v1 dispatch guard back to v1 behavior, no relaunch needed");

  // End-day closes the segment and removes the marker (cleanup).
  await b.input("/end-day");
  assert.equal(dayControl({ stateDir: root, today }, "owner"), undefined);
  assert.ok(!existsSync(join(root, `${today}.pi-mode`)));
  assert.deepEqual(segments.map(s => `${s.action}:${s.mode}:${s.reason ?? "-"}`),
    ["start:v2:-", "resume:v2:-", "resume:v2:-", "end:v2:rollback", "start:v1:-", "end:v1:end-day"]);

  // Accounting: feed the captured segment/outcome stream through the real ledger
  // with a stub usage source — one missing source, one billing reset crossing.
  const R1 = Date.now() + 2 * 86400000, R2 = R1 + 3600000;
  let collectCalls = 0;
  const bus = new Map<string, (d: unknown) => void>();
  const measured = registerAccounting({ on: () => () => {}, events: { on: (name: string, fn: (d: unknown) => void) => {
    bus.set(name, fn); return () => bus.delete(name);
  } } } as never, async () => {
    collectCalls++;
    if (collectCalls === 3) throw new Error(SECRET); // missing usage source -> empty samples, day goes on
    const used = collectCalls === 4 ? 3 : collectCalls === 2 ? 41 : 40; // reset drops 41 -> 3, never subtracted across
    return [{ provider: "opencode", at: R1 - 86400000 + collectCalls * 1000, windows: [{ label: "5-hour", used, reset: collectCalls === 4 ? R2 : R1 }] }];
  }) as any;
  const send = (name: string, data: unknown) => bus.get(name)?.(data);
  send("daily:segment", segments[0]); await measured();
  for (const o of outcomes) send("daily:outcome", o);
  send("daily:segment", segments[1]); await measured();
  send("daily:segment", segments[2]); await measured();
  send("daily:segment", segments[3]); await measured();
  send("daily:segment", segments[4]); await measured();
  send("daily:segment", segments[5]); await measured();
  measured.shutdown();
  assert.equal(collectCalls, 4, "v1 segments capture nothing");
  const jsonl = join(root, "pi-metrics", `${today}.jsonl`);
  const rows = readFileSync(jsonl, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.deepEqual(rows.flatMap(r => r.phase ?? []), ["start", "resume", "resume", "end"]);
  const ledgerOutcomes = Object.fromEntries(Object.keys(ledgerHand).map(k =>
    [k, rows.filter(r => r.outcome === k).length]));
  assert.deepEqual(ledgerOutcomes, ledgerHand, "ledger totals match the hand-counted live outcomes");
  const samples = rows.filter(r => r.phase).map(r => r.samples);
  assert.deepEqual(samples.map(s => s[0]?.windows?.[0]?.used ?? null), [40, 41, null, 3]);
  assert.equal(samples[2].length, 0, "missing source is recorded empty, not zero-filled");
  assert.deepEqual(samples.map(s => s[0]?.windows?.[0]?.reset ?? null), [R1, R1, null, R2]);
  assert.ok(rows.some(r => r.rollback));
  assert.equal(statSync(jsonl).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "pi-metrics")).mode & 0o777, 0o700);
  assert.doesNotMatch(readFileSync(jsonl, "utf8"), new RegExp(SECRET));

  // pi-day-metrics --v2 over a fake session file built from the harness entries:
  // same hand totals, mixed day flagged, allowance keeps resets unsubtracted.
  const sessDir = join(root, ".pi/agent/sessions/proj");
  mkdirSync(sessDir, { recursive: true });
  const segRows = entries.filter(e => e.customType === "daily-segment")
    .map(e => ({ type: "custom", customType: "daily-segment", data: e.data }));
  const firstAt = Date.parse(segRows[0].data.at);
  const assistant = { type: "message", id: "m1", message: { role: "assistant", provider: "opencode-go",
    model: "deepseek-v4.1-flash", content: SECRET, timestamp: firstAt + 1000, durationMs: 10, stopReason: "stop",
    usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0,
      cost: { input: 0.001, cacheRead: 0, cacheWrite: 0, output: 0.001 } } } };
  const sessionRows = [{ type: "session", version: 3, id: "owner", timestamp: segRows[0].data.at },
    segRows[0], assistant, ...segRows.slice(1)];
  writeFileSync(join(sessDir, "owner.jsonl"), sessionRows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const script = fileURLToPath(new URL("../../../bin/pi-day-metrics", import.meta.url));
  const python3 = ["/opt/homebrew/bin/python3", "/usr/bin/python3"].find(p => existsSync(p)) ?? "python3";
  const out = execFileSync(python3, [script, "--v2", today], { encoding: "utf8",
    env: { ...process.env, HOME: root, RUN_DAY_STATE_DIR: root, TZ: "UTC" } });
  assert.doesNotMatch(out, new RegExp(SECRET));
  const report = JSON.parse(out);
  assert.equal(report.segments, 1);
  assert.equal(report.mixed_v1, true);
  for (const [k, v] of Object.entries(ledgerHand)) assert.equal(report.outcomes_observed[k] ?? null, v === 0 ? null : v, k);
  const fiveHour = report.allowance.samples.filter((s: any) => s.window === "5-hour");
  assert.deepEqual(fiveHour.map((s: any) => s.used_pct), [40, 41, 3]);
  assert.deepEqual(fiveHour.map((s: any) => s.change_pp), [null, 1, null], "no subtraction across the reset");
  assert.deepEqual(fiveHour.map((s: any) => s.reset_changed), [false, false, true]);
  assert.ok(!JSON.stringify(entries).includes(SECRET), "no fixture secret in session telemetry entries");
});

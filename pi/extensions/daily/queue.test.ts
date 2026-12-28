import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import daily from "./index.ts";
import { v2Defaults } from "./models.ts";
import { queueText, reconcileQueue, resultCurrent, type QueueInput } from "./queue.ts";
import { DayWatcher } from "./watch.ts";

const today = "2026-01-01";
const plan = (...lines: string[]) => ["<!-- start-day:start -->", ...lines, "<!-- start-day:end -->"].join("\n");
const row = (key: string, stage = "simple") => `- ${key} | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=${stage}`;
const state = (...rows: string[]) => [`# run-day ${today}`, "max_agents: 2", "priority: -", ...rows, "notes:"].join("\n");
const fixture: QueueInput = { today, diary: plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix", "- [ ] audit <!-- p1 -->"),
  state: state(row("p1"), row("ecfx-12", "approach"), row("ecfx-11")), provisional: "", pool: [v2Defaults.worker, v2Defaults.bounded], approved: true };
test("a priority lock reads only the top-level priority header and blocks other plan lines", () => {
  const diary = plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix");
  const s = `${state(row("ecfx-11"), row("ecfx-12")).replace("priority: -", "priority: ecfx-11")}\n  priority: ecfx-12`;
  const q = reconcileQueue({ ...fixture, diary, state: s });
  assert.equal(q.error, "");
  assert.deepEqual(q.eligible.map(c => c.label), ["ECFX-11"]);
  assert.equal(q.candidates.find(c => c.key === "ecfx-12")?.blocked, "priority lock");
});

const labels = (overrides: Partial<QueueInput>) => reconcileQueue({ ...fixture, ...overrides }).eligible.map(c => c.label);

// Invoke every handler registered for an event (accounting's message_end and the queue's
// message_end both run in pi), threading a replaced message into the next handler and
// stopping at a block/handled result. A first non-undefined result wins.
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
  const handlers = new Proxy({} as Record<string, (e: any, c?: any) => any>, {
    get: (_t, prop) => typeof prop === "string" ? (e: any, c?: any) => fire(prop, e, c) : undefined,
  });
  return { handlers, add: (name: string, fn: Function) => { byName.set(name, [...(byName.get(name) ?? []), fn]); } };
}

test("full plan order, cap, priority, aliases, promotion conflict and due waits", () => {
  assert.deepEqual(labels({}), ["ECFX-11", "ECFX-12-approach"]);
  assert.deepEqual(labels({ diary: plan("z".repeat(8000), "- [ ] audit <!-- p1 -->", "- [ ] ECFX-12 fix", "- [ ] ECFX-11 fix") }), ["P1", "ECFX-12-approach"]);
  const locked = fixture.state.replace("priority: -", "priority: ecfx-12");
  assert.deepEqual(labels({ state: locked }), ["ECFX-12-approach"]);
  const provisional = state(row("ecfx-12").replace("owner=main", "owner=external:ECFX-12"));
  assert.deepEqual(labels({ provisional, state: locked }), []);
  assert.deepEqual(labels({ provisional }), ["ECFX-11", "P1"]);
  assert.deepEqual(labels({ state: locked, diary: fixture.diary.replace("[ ] ECFX-12", "[X] ECFX-12") }), ["ECFX-11", "P1"]);
  assert.deepEqual(labels({ state: state(row("ecfx-11"), row("offplan").replace("agent=- | round=-", "agent=x | round=y")) }), []);
  const waiting = state(row("ecfx-11") + " | waiting=scheduled | check=" + today);
  assert.equal(reconcileQueue({ ...fixture, state: waiting }).due[0].key, "ecfx-11");
  for (const bad of [waiting, "", state(row("ecfx-11", "unknown")), state(row("ecfx-11").replace("needs_you=no", "needs_you=yes")),
    state(row("ecfx-11"), row("ecfx-11")), state(row("ecfx-11")).replace("max_agents: 2", "max_agents: ?"), state(row("ecfx-11") + " | owner=main")])
    assert.deepEqual(labels({ state: bad }), []);
  assert.deepEqual(labels({ approved: false }), []);
  assert.deepEqual(labels({ pool: [] }), []);
});

test("queue uses distinct worker, complex and bounded models with deterministic fallback", () => {
  const models = { ...v2Defaults, worker: "p/worker", complex: "p/complex", bounded: "p/bounded" };
  const mr = "ecfx/backend!21";
  const reviewRow = row("dashboard-7", "review").replace("class=auto", "class=review")
    .replace("mr=-", "mr=ecfx/ecfx-dashboard!7") + ` | sha=${"a".repeat(40)}`;
  const s = state(row("ecfx-11", "simple"), row("ecfx-12", "approach"), row("ecfx-13", "retry"),
    row("ecfx-14", "round").replace("mr=-", `mr=${mr}`), reviewRow).replace("max_agents: 2", "max_agents: 6");
  const diary = plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 approach", "- [ ] ECFX-13 retry", "- [ ] ECFX-14 round",
    "- [ ] review [dashboard!7](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/7)");
  const base = { ...fixture, diary, state: s, models, gates: [mr, "ecfx/ecfx-dashboard!7"],
    pool: ["p/worker", "p/complex", "p/bounded"] };
  const q = reconcileQueue(base);
  assert.equal(q.error, "");
  assert.deepEqual(Object.fromEntries(q.eligible.map(c => [c.label, c.model])), {
    "ECFX-11": "p/worker", "ECFX-12-approach": "p/complex", "ECFX-13": "p/complex",
    "ECFX-14": "p/bounded", "DASHBOARD-7": "p/bounded",
  });
  const modelOf = (pool: string[], key: string) =>
    reconcileQueue({ ...base, pool }).candidates.find(c => c.key === key)?.model;
  assert.equal(modelOf(["p/complex", "p/bounded"], "ecfx-11"), "p/complex", "ticket falls back from missing worker");
  assert.equal(modelOf(["p/complex", "p/bounded"], "dashboard-7"), "p/bounded");
  assert.equal(modelOf(["p/worker", "p/bounded"], "ecfx-12"), "p/worker", "approach falls back from missing complex");
  assert.equal(modelOf(["p/worker", "p/bounded"], "ecfx-13"), "p/worker", "retry falls back from missing complex");
  assert.equal(modelOf(["p/worker", "p/complex"], "dashboard-7"), "p/worker", "review falls back from missing bounded");
  assert.equal(modelOf(["p/worker", "p/complex"], "ecfx-14"), "p/worker", "round falls back from missing bounded");
  const none = reconcileQueue({ ...base, pool: [] });
  assert.deepEqual(none.eligible, []);
  assert.ok(none.candidates.every(c => c.blocked === "no live worker"));
});

test("round and review count, review requires gate and exact evidence revision", () => {
  const mr = "ecfx/backend!21";
  const review = row("ecfx-11", "review").replace("class=auto", "class=review").replace("mr=-", `mr=${mr}`) + ` | sha=${"a".repeat(40)}`;
  const input = { ...fixture, state: state(review, row("ecfx-12", "round").replace("mr=-", `mr=${mr}`)) };
  assert.deepEqual(labels(input), ["ECFX-12"]);
  const q = reconcileQueue({ ...input, gates: [mr] });
  assert.deepEqual(q.eligible.map(c => c.route), ["review", "round"]);
  const reservations = [{ key: "ecfx-11", route: q.eligible[0].route, revision: q.eligible[0].revision, id: "job", call: "a" }];
  const recorded = { ...input, reservations, state: input.state.replace("agent=-", "agent=job") };
  const bound = reconcileQueue(recorded);
  assert.equal(bound.free, 1);
  assert.ok(resultCurrent(bound, "job"));
  assert.ok(!resultCurrent(reconcileQueue({ ...recorded, state: recorded.state.replace("sha=a", "sha=b") }), "job"));
  assert.ok(!resultCurrent(reconcileQueue({ ...recorded, diary: fixture.diary.replace("fix", "changed") }), "job"));
  assert.equal(reconcileQueue({ ...input, reservations: bound.reservations }).free, 1);
  assert.equal(reconcileQueue({ ...input, reservations: bound.reservations, finished: ["job"] }).free, 2);
});

test("Pi replay: inert dry, trusted go, simultaneous launches, duplicate callback, reload and rollback", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-queue-"));
  const old = { ...process.env };
  const env = { HOME: root, DOTFILES_DIR: root, WIKI_DIR: root, PATH: root, DECISIONS_DIR: root, RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: root, PI_SUB_STATE_DIR: root };
  Object.assign(process.env, env);
  delete process.env.PI_SUBAGENT;
  mkdirSync(join(root, "diary"));
  const diary = join(root, "diary", today + ".md"), file = join(root, today + ".md");
  writeFileSync(diary, fixture.diary);
  const entries: any[] = [], outcomes: any[] = [], notices: string[] = [];
  const parent = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
  const ctx = { sessionManager: { getSessionId: () => "owner", getEntries: () => entries, getBranch: () => entries },
    model: parent, scopedModels: [], modelRegistry: { getAvailable: () => [parent, { provider: "qwen-token-plan-individual", id: "qwen4-max" }] },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (s: string) => notices.push(s) } };
  const open = async () => {
    const hub = handlerHub();
    const handlers = hub.handlers;
    let watch: any;
    daily({ on: hub.add,
      registerTool(def: any) { watch = def; }, registerCommand() {}, registerEntryRenderer() {}, setModel: () => true, setThinkingLevel() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
      events: { emit(name: string, data: unknown) { if (name === "daily:outcome") outcomes.push(data); } } } as never);
    await handlers.session_start({ reason: "startup" }, ctx);
    return { handlers, input: (text: string, source = "interactive") => handlers.input({ text, source }, ctx),
      watch: () => watch.execute("w", { action: "start" }),
      call: (label: string, role = "worker", toolCallId = label) => handlers.tool_call({ toolName: "subagent", toolCallId, input: { role, label, model: v2Defaults.bounded, task: "test" } }, ctx) };
  };
  let a = await open();
  t.after(() => {
    a.handlers.session_shutdown();
    for (const key of [...Object.keys(env), "PI_SUBAGENT"]) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    rmSync(root, { force: true, recursive: true });
  });
  await a.input("/run-day --v2 --dry");
  assert.match(notices[0], /triage/);
  assert.equal(entries.length, 0);
  await a.input("/run-day --v2");
  await a.input("go ahead", "extension");
  writeFileSync(file, fixture.state);
  assert.ok(a.handlers.tool_call({ toolName: "run_day_watch", input: { action: "start" } }, ctx).block);
  await a.input("go ahead");
  await a.watch();
  const sections: any = {};
  a.handlers.before_agent_start({ systemPromptOptions: { sections } }, ctx);
  assert.match(sections.daily_queue, /ECFX-11: next/);
  assert.ok(a.call("P1").block);
  assert.equal(a.call("ECFX-11"), undefined);
  // A synchronous subagent tool error is known-not-launched: the reservation added at
  // tool_call (matched by call id, no agent id yet) is released, so the key can relaunch.
  a.handlers.tool_result({ toolName: "subagent", toolCallId: "ECFX-11", input: {}, isError: true, details: {} });
  assert.equal(a.call("ECFX-11"), undefined, "known launch error releases the reservation");
  assert.ok(a.call("ECFX-11", "worker", "b").block);
  assert.ok(a.call("ECFX-12").block);
  assert.ok(a.call("ECFX-12-approach").block);
  assert.equal(a.call("ECFX-12-approach", "researcher"), undefined);
  assert.ok(a.call("P1").block);
  const callback = { toolName: "subagent", toolCallId: "ECFX-11", details: { id: "job" } };
  a.handlers.tool_result(callback);
  a.handlers.tool_result(callback);
  writeFileSync(file, fixture.state.replace(row("ecfx-11"), row("ecfx-11").replace("agent=-", "agent=job")));
  a.handlers.session_shutdown();
  a = await open();
  assert.ok(a.call("P1").block, "unconfirmed sibling remains reserved after reload");
  const wake = { message: { role: "custom", customType: "pi-sub", content: "[pi-sub] #1 done\nsecret report\nresult: /tmp/job/result.md   activity: /tmp/job/events.jsonl" } };
  assert.equal(a.handlers.message_end(wake), undefined);
  writeFileSync(diary, fixture.diary.replace("fix", "changed"));
  assert.doesNotMatch(a.handlers.message_end(wake).message.content, /secret report/);
  assert.deepEqual(outcomes.map(o => o.kind), ["rejected", "rejected", "rejected", "rejected", "dispatch", "rejected", "wake", "wake", "stale"]);
  assert.ok(outcomes.every(o => o.segment && Object.keys(o).length === 2));
  await a.input("/run-day --v1");
  assert.ok(a.call("P1").block);
  a.handlers.agent_settled();
  assert.equal(a.call("unrelated"), undefined);
});

test("only v2 suppresses unchanged idle and exact duplicates; edits, inbox, due and new events survive", async t => {
  const root = mkdtempSync(join(tmpdir(), "queue-wake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { today, diary: join(root, "day"), runState: join(root, "run"), seen: join(root, "seen"), playbook: "", slack: "", recheckMarker: join(root, "check") };
  writeFileSync(paths.diary, plan("- [ ] ECFX-11 fix"));
  writeFileSync(paths.runState, state(row("ecfx-11") + " | waiting=approval"));
  let v2 = true, suppressed = 0;
  const wakes: string[] = [], inbox: string[] = [];
  const event = { kind: "comment", ticket: "ECFX-11", url: "url", at: "time", summary: "new" };
  const watcher = new DayWatcher({ paths: () => paths, v2: () => v2, idle: () => true, suppressed: () => suppressed++,
    holdsLock: () => true, listInbox: () => inbox, wake: s => wakes.push(s), notify() {}, friction() {}, note() {},
    lidAndGraphics: async () => ({ lid: "", systemstate: "" }), changes: async () => ({ code: 0, stdout: JSON.stringify(event), stderr: "" }) });
  const tick = (now: number) => watcher.checkBusy(now, { turnRunning: false, userWrote: false });
  assert.equal(watcher.checkPlan(false), null);
  tick(1);
  assert.equal(tick(600001), null);
  assert.equal(suppressed, 1);
  writeFileSync(paths.diary, plan("- [ ] ECFX-11 edited"));
  assert.match(watcher.checkPlan(false)!, /changed/);
  inbox.push("20260101T090000-ECFX-11-aaaa.md");
  assert.ok(watcher.checkInbox());
  await watcher.checkEvents();
  await watcher.checkEvents();
  assert.equal(suppressed, 2);
  event.summary = "second";
  await watcher.checkEvents();
  assert.equal(wakes.length, 3);
  writeFileSync(paths.runState, state(row("ecfx-11") + ` | waiting=decision | check=${today}`));
  assert.match(watcher.checkRechecks(false, today)!, /decision/);
  v2 = false;
  assert.match(tick(1200001)!, /daily-idle/);
  await watcher.checkEvents();
  assert.equal(wakes.length, 4);
});

test("staged routes, children, priority idle, evidence and reservations fail closed", () => {
  const childDiary = plan("- [ ] audit <!-- p2 -->", "  - [ ] do thing", "- [ ] ECFX-11 fix");
  const childState = state(row("p2", "child").replace("class=auto", "class=steps"), row("ecfx-11"));
  assert.deepEqual(labels({ diary: childDiary, state: childState }), ["ECFX-11", "P2"]);
  assert.deepEqual(labels({ diary: plan("- [ ] audit <!-- p2 -->", "  - [x] done"),
    state: state(row("p2", "child").replace("class=auto", "class=steps")) }), []);
  const approach = reconcileQueue({ ...fixture, diary: plan("- [ ] audit <!-- p1 -->"), state: state(row("p1", "approach")) });
  assert.equal(approach.eligible[0].label, "P1-approach");
  assert.equal(approach.eligible[0].role, "researcher");
  assert.equal(approach.eligible[0].route, "approach");
  assert.equal(approach.eligible[0].model, v2Defaults.worker);
  const approved = reconcileQueue({ ...fixture, diary: plan("- [ ] audit <!-- p1 -->"), state: state(row("p1", "approved")) });
  assert.equal(approved.eligible[0].label, "P1");
  assert.equal(approved.eligible[0].route, "ticket");
  assert.equal(approved.eligible[0].role, "worker");
  const unstaged = reconcileQueue({ ...fixture, diary: plan("- [ ] audit <!-- p1 -->"),
    state: state(row("p1").replace(" | stage=simple", "")) });
  assert.deepEqual(unstaged.eligible, []);
  assert.match(unstaged.candidates[0].blocked, /classify/);

  const lockDiary = plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix");
  const lockState = state(row("ecfx-11") + " | waiting=approval", row("ecfx-12")).replace("priority: -", "priority: ecfx-11");
  const locked = reconcileQueue({ ...fixture, diary: lockDiary, state: lockState });
  assert.deepEqual(locked.eligible, []);
  assert.equal(locked.idle, true);
  const needsCheck = state(row("ecfx-11") + " | waiting=decision", row("ecfx-12")).replace("priority: -", "priority: ecfx-11");
  assert.equal(reconcileQueue({ ...fixture, diary: lockDiary, state: needsCheck }).idle, false);
  const checked = state(row("ecfx-11") + " | waiting=decision | check=2099-01-01", row("ecfx-12"))
    .replace("priority: -", "priority: ecfx-11");
  assert.equal(reconcileQueue({ ...fixture, diary: lockDiary, state: checked }).idle, true);
  const decided = state(row("ecfx-11").replace("needs_you=no", "needs_you=yes") + " | waiting=decision | check=2099-01-01");
  assert.equal(reconcileQueue({ ...fixture, diary: plan("- [ ] ECFX-11 fix"), state: decided }).idle, true);
  assert.equal(reconcileQueue({ ...fixture, diary: plan("- [ ] ECFX-11 fix"),
    state: state(row("ecfx-11") + " | waiting=scheduled | check=2099-13-99") }).idle, false);

  const external = state(row("ecfx-11").replace("owner=main", "owner=external:ECFX-11"), row("ecfx-12"));
  const ext = reconcileQueue({ ...fixture, diary: lockDiary, state: external });
  assert.deepEqual(ext.eligible.map(c => c.label), ["ECFX-12"]);
  assert.equal(ext.candidates[0].blocked, "external");
  assert.deepEqual(labels({ diary: plan("- [ ] ECFX-11 ship dashboard!1", "- [ ] ECFX-12 fix"),
    state: state(row("ecfx-11"), row("ecfx-12")) }), ["ECFX-12"]);
  assert.ok(!labels({ notes: "## ecfx-11\n- 09:00 done: shipped\n" }).includes("ECFX-11"));
  assert.deepEqual(labels({ diary: plan("- [ ] ECFX-11 fix"),
    state: state(row("ecfx-11", "simple").replace("class=auto", "class=me")) }), []);

  const hold = { call: "call-1", key: "ecfx-11", route: "ticket" as const, revision: "r" };
  const held = reconcileQueue({ ...fixture, reservations: [hold] });
  assert.ok(!held.eligible.some(c => c.key === "ecfx-11"));
  assert.equal(held.free, 1);
  assert.equal(held.occupied, 1);
  assert.match(queueText(held), /Reconcile ecfx-11: launch uncertain; do not retry/);
  assert.ok(reconcileQueue({ ...fixture, reservations: [hold, { ...hold }] }).error);
  assert.ok(reconcileQueue({ ...fixture, reservations: [{ ...hold, route: "bogus" } as never] }).error);

  const bads = [
    state(row("ecfx-11")).replace("class=auto", "class=auto | bogus=1"),
    state(row("ecfx-11")) + "\n  - ecfx-11 | owner=main",
    state(row("ecfx-11").replace("agent=-", "agent=dup"), row("ecfx-12").replace("agent=-", "agent=dup")),
    state(row("ecfx-11"), row("ecfx-11")),
    state(row("ecfx-11")).replace("max_agents: 2", "max_agents: x"),
    state(row("ecfx-11")).replace("priority: -", "priority: unknown-9"),
    state(row("ecfx-11")).replace("# run-day 2026-01-01", "# run-day 2025-01-01"),
  ];
  for (const bad of bads) {
    const q = reconcileQueue({ ...fixture, state: bad });
    assert.ok(q.error);
    assert.equal(q.eligible.length, 0);
  }
  assert.ok(reconcileQueue({ ...fixture, provisional: state(row("ecfx-11")) }).error);

  const reviewRow = row("dashboard-7", "review").replace("class=auto", "class=review")
    .replace("mr=-", "mr=ecfx/ecfx-dashboard!7") + ` | sha=${"a".repeat(40)}`;
  const reviewDiary = plan("- [ ] review [dashboard!7](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/7)");
  const noGate = reconcileQueue({ ...fixture, diary: reviewDiary, state: state(reviewRow) });
  assert.deepEqual(noGate.eligible, []);
  assert.match(noGate.candidates[0].blocked, /review-gate/);
  assert.equal(reconcileQueue({ ...fixture, diary: reviewDiary, state: state(reviewRow), gates: ["ecfx/ecfx-dashboard!7"] }).eligible[0].label, "DASHBOARD-7");
  assert.deepEqual(reconcileQueue({ ...fixture, diary: reviewDiary,
    state: state(reviewRow.replace("a".repeat(40), "short")), gates: ["ecfx/ecfx-dashboard!7"] }).eligible, []);
});

async function replayFixture(t: import("node:test").TestContext, opts: { diary?: string; state?: string; worker?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "daily-queue-replay-"));
  const old = { ...process.env };
  const env: Record<string, string> = { HOME: root, DOTFILES_DIR: root, WIKI_DIR: join(root, "wiki"), PATH: root, DECISIONS_DIR: root,
    RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: root, PI_SUB_STATE_DIR: root, FRICTION_LIVE_WORKER: "1" };
  Object.assign(process.env, env);
  delete process.env.PI_SUBAGENT;
  mkdirSync(join(root, "wiki", "diary"), { recursive: true });
  const diaryPath = join(root, "wiki", "diary", `${today}.md`), statePath = join(root, `${today}.md`);
  if (opts.diary !== undefined) writeFileSync(diaryPath, opts.diary);
  if (opts.state !== undefined) writeFileSync(statePath, opts.state);
  const entries: any[] = [], outcomes: any[] = [], notices: string[] = [], sent: { content: string; triggerTurn?: boolean }[] = [];
  const parent = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
  const worker = { provider: "opencode-go", id: "muse-ember-1.1" };
  const qwen = { provider: "qwen-token-plan-individual", id: "qwen4-max" };
  const scoped = [{ model: parent }];
  if (opts.worker) scoped.push({ model: worker });
  const ctx: any = { sessionManager: { getSessionId: () => "owner", getEntries: () => entries, getBranch: () => entries },
    model: parent, scopedModels: scoped, modelRegistry: { getAvailable: () => [parent, worker, qwen] },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (s: string) => notices.push(s) } };
  const opened: any[] = [];
  const open = async (reason = "startup") => {
    const hub = handlerHub();
    const handlers = hub.handlers;
    let tool: any;
    daily({ on: hub.add, registerTool(def: any) { tool = def; }, registerCommand() {}, registerEntryRenderer() {},
      setModel: async (m: any) => { ctx.model = m; return true; }, setThinkingLevel() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
      events: { emit(name: string, data: unknown) { if (name === "daily:outcome") outcomes.push(data); } },
      sendMessage(m: { content: string }, o?: { triggerTurn?: boolean }) { sent.push({ content: m.content, triggerTurn: o?.triggerTurn }); },
      sendUserMessage() {}, getSessionName: () => undefined, setSessionName() {} } as never);
    await handlers.session_start({ reason }, ctx);
    const inst = {
      handlers, ctx,
      watch: async () => (await tool.execute("w", { action: "start" })).content[0].text,
      input: (text: string, source = "interactive") => handlers.input({ text, source }, ctx),
      call: (label: string, role = "worker", model = v2Defaults.bounded, task = "test", id = label) =>
        handlers.tool_call({ toolName: "subagent", toolCallId: id, input: { role, label, model, task } }, ctx),
      result: (call: string, id: string) => handlers.tool_result({ toolName: "subagent", toolCallId: call, input: {}, isError: false, details: { id } }, ctx),
      bash: (command: string, isError = false, text = "") => handlers.tool_result({ toolName: "bash", toolCallId: command, input: { command }, isError,
        ...(text ? { content: [{ type: "text", text }] } : {}) }, ctx),
      read: (text?: string, isError = false) => handlers.tool_result({ toolName: "read", toolCallId: "read", input: { path: diaryPath }, isError,
        content: [{ type: "text", text: text ?? readFileSync(diaryPath, "utf8") }] }, ctx),
      boot: (action: string, input: Record<string, unknown> = {}) => handlers.tool_call({ toolName: action, toolCallId: `b-${action}`, input }, ctx),
      close: () => handlers.session_shutdown?.(),
    };
    opened.push(inst);
    return inst;
  };
  t.after(() => {
    for (const inst of opened) {
      try { inst.close(); } catch { /* already closed */ }
    }
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    if (old.PI_SUBAGENT === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old.PI_SUBAGENT;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, diaryPath, statePath, entries, outcomes, notices, sent, ctx, open,
    writeDiary: (text: string) => writeFileSync(diaryPath, text), writeState: (text: string) => writeFileSync(statePath, text) };
}

test("v2 replay: approval, staged approach, duplicate concurrent launches and stale callbacks", async t => {
  const diary = plan("- [ ] ECFX-30 gated fix", "- [ ] ECFX-31 simple fix");
  const stateText = state(row("ecfx-30", "approach"), row("ecfx-31", "simple"));
  const f = await replayFixture(t, { worker: true, diary, state: stateText });
  let a = await f.open();
  await a.input("/run-day --v2");
  assert.ok(a.boot("write", { path: f.statePath, content: "x" }).block, "state write waits for go ahead");
  assert.ok(a.boot("run_day_watch", { action: "start" }).block, "watcher waits for go ahead");
  assert.ok(a.call("ECFX-30-approach", "researcher", v2Defaults.worker).block, "launch waits for go ahead");
  await a.input("go ahead");
  await a.watch();
  assert.ok(a.call("ECFX-30-approach", "worker", v2Defaults.worker).block, "approach forbids worker implementation");
  assert.ok(a.call("ECFX-30-approach", "researcher", v2Defaults.bounded).block, "approach uses the complex model");
  assert.ok(a.call("ECFX-30", "worker", v2Defaults.worker).block, "must use the queue label");
  assert.equal(a.call("ECFX-30-approach", "researcher", v2Defaults.worker, "approach brief", "call-1"), undefined);
  assert.ok(a.call("ECFX-30-approach", "researcher", v2Defaults.worker, "approach brief", "call-1").block, "duplicate callback id");
  assert.ok(a.call("ECFX-30-approach", "researcher", v2Defaults.worker, "approach brief", "call-2").block, "duplicate concurrent work");
  const sections: any = {};
  a.handlers.before_agent_start({ systemPromptOptions: { sections } }, f.ctx);
  assert.match(sections.daily_queue, /Reconcile ecfx-30: launch uncertain; do not retry/);
  assert.equal(a.call("ECFX-31", "worker", v2Defaults.worker, "simple brief", "call-3"), undefined, "uncertain hold blocks that key, not other slots");
  a.result("call-1", "jobA");
  a.result("call-1", "jobA");
  assert.equal(f.outcomes.filter(o => o.kind === "dispatch").length, 1);
  f.writeState(state(row("ecfx-30", "approach").replace("agent=-", "agent=jobA"), row("ecfx-31", "simple")));
  const wake = { message: { role: "custom", customType: "pi-sub", content:
    "[pi-sub] #1 researcher (opencode-go/muse-ember-1.1) done in 1m0s · ECFX-30-approach\nresult: /tmp/jobA/result.md   activity: /tmp/jobA/events.jsonl" } };
  assert.equal(a.handlers.message_end(wake), undefined, "current completion stays");
  f.writeDiary(plan("- [ ] ECFX-30 changed fix", "- [ ] ECFX-31 simple fix"));
  assert.doesNotMatch(a.handlers.message_end(wake).message.content, /result\.md/);
  assert.ok(a.boot("subagent_result", { id: "jobA" }).block);
  assert.ok(f.outcomes.filter(o => o.kind === "stale").length >= 2);
  assert.ok(f.outcomes.every(o => o.segment && Object.keys(o).length === 2));
  a.ctx.model = { provider: "qwen-token-plan-individual", id: "qwen4-max" };
  assert.ok(a.call("ECFX-31", "worker", v2Defaults.worker, "simple brief", "call-4").block, "parent model is checked");
  a.close();
});

test("v2 replay: approved approach brief and review gate guards", async t => {
  const reviewRow = row("dashboard-7", "review").replace("class=auto", "class=review")
    .replace("mr=-", "mr=ecfx/ecfx-dashboard!7") + ` | sha=${"a".repeat(40)}`;
  const diary = plan("- [ ] ECFX-40 gated fix", "- [ ] review [dashboard!7](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/7)");
  const stateText = state(row("ecfx-40", "approved"), reviewRow);
  const f = await replayFixture(t, { diary, state: stateText });
  mkdirSync(join(f.root, "scratch"), { recursive: true });
  writeFileSync(join(f.root, "scratch", "approach-ecfx-40.md"), "Use the saved approach.\n");
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  assert.ok(a.call("ECFX-40", "worker", v2Defaults.bounded, "brief without approach").block);
  assert.ok(a.call("ECFX-40", "researcher", v2Defaults.bounded, "Use the saved approach.").block);
  assert.equal(a.call("ECFX-40", "worker", v2Defaults.bounded, "brief\nUse the saved approach."), undefined);
  a.result("ECFX-40", "apprJob");
  assert.ok(a.call("DASHBOARD-7", "worker", v2Defaults.bounded, "review brief").block, "review gate is required");
  a.bash("review-gate ecfx/ecfx-dashboard 7", true);
  assert.ok(a.call("DASHBOARD-7", "worker", v2Defaults.bounded, "review brief", "rev-fail").block, "failed gate does not count");
  a.bash("~/.local/bin/review-gate ecfx/ecfx-dashboard 7");
  assert.equal(a.call("DASHBOARD-7", "worker", v2Defaults.bounded, "review brief", "rev-fail-launch"), undefined);
  a.handlers.tool_result({ toolName: "subagent", toolCallId: "rev-fail-launch", input: {}, isError: true, details: {} }, f.ctx);
  assert.equal(a.call("DASHBOARD-7", "worker", v2Defaults.bounded, "review brief", "rev-blocked"), undefined, "sync launch error restores the consumed review gate");
  a.handlers.tool_execution_end({ toolName: "subagent", toolCallId: "rev-blocked", isError: true }, f.ctx);
  assert.equal(a.call("DASHBOARD-7", "worker", v2Defaults.bounded, "review brief", "rev-2"), undefined, "later-guard block restores the consumed review gate");
  a.result("rev-2", "revJob");
  assert.equal(f.outcomes.filter(o => o.kind === "dispatch").length, 2, "failed launch records no dispatch");
});

test("v2 outcomes: verified on guarded main-owned tick, rework on retry dispatch, correction not emitted", async t => {
  const diary = plan("- [ ] ECFX-71 retry fix", "- [ ] ECFX-72 user thing");
  const retry = row("ecfx-71", "retry").replace("retries=0", "retries=1");
  const me = row("ecfx-72").replace("class=auto", "class=me");
  const f = await replayFixture(t, { diary, state: state(retry, me) });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  await a.input("no, do it another way");
  assert.equal(a.call("ECFX-71", "worker", v2Defaults.bounded, "retry brief", "retry-call"), undefined);
  a.result("retry-call", "jobR");
  assert.deepEqual(f.outcomes.map(o => o.kind), ["dispatch", "rework"]);

  const badTick = a.handlers.tool_call({ toolName: "edit", toolCallId: "tick-bad", input: { path: f.diaryPath,
    edits: [{ oldText: "- [ ] ECFX-71 retry fix", newText: "- [x] ECFX-71 retry fix" }] } }, f.ctx);
  assert.ok(badTick.block, "tick without evidence stays blocked");
  assert.equal(f.outcomes.filter(o => o.kind === "verified").length, 0);

  const meTick = a.handlers.tool_call({ toolName: "edit", toolCallId: "tick-me", input: { path: f.diaryPath,
    edits: [{ oldText: "- [ ] ECFX-72 user thing", newText: "- [x] ECFX-72 user thing · merged" }] } }, f.ctx);
  assert.equal(meTick, undefined);
  a.handlers.tool_result({ toolName: "edit", toolCallId: "tick-me", input: {}, isError: false, details: {} }, f.ctx);
  assert.equal(f.outcomes.filter(o => o.kind === "verified").length, 0, "user-owned me item is not a verified outcome");

  const goodTick = a.handlers.tool_call({ toolName: "edit", toolCallId: "tick-done", input: { path: f.diaryPath,
    edits: [{ oldText: "- [ ] ECFX-71 retry fix", newText: "- [x] ECFX-71 retry fix · merged" }] } }, f.ctx);
  assert.equal(goodTick, undefined);
  a.handlers.tool_result({ toolName: "edit", toolCallId: "tick-done", input: {}, isError: false, details: {} }, f.ctx);
  assert.deepEqual(f.outcomes.map(o => o.kind), ["dispatch", "rework", "verified"]);
  assert.ok(!f.outcomes.some(o => o.kind === "correction"), "correction stays manual/unemitted");
});

test("v2 rollback and new segment keep prior reservations fail-closed", async t => {
  const diary = plan("- [ ] ECFX-80 fix");
  const f = await replayFixture(t, { diary, state: state(row("ecfx-80", "simple")) });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  assert.equal(a.call("ECFX-80", "worker", v2Defaults.bounded, "brief", "call-old"), undefined);
  await a.input("/run-day --v1");
  await a.input("/run-day --v2");
  await a.input("go ahead");
  a.handlers.agent_settled();
  const saved = f.entries.filter(e => e.customType === "daily-queue").at(-1).data;
  assert.ok(saved.reservations.some((r: any) => r.call === "call-old"), "prior-segment reservation is preserved, not dropped");
  assert.ok(a.call("ECFX-80", "worker", v2Defaults.bounded, "brief", "call-new").block);
  const sections: any = {};
  a.handlers.before_agent_start({ systemPromptOptions: { sections } }, f.ctx);
  assert.match(sections.daily_queue, /Reconcile ecfx-80: launch uncertain; do not retry/);
});

test("v1 replay keeps v1 dispatch, message and outcome behavior", async t => {
  const diary = plan("- [ ] ECFX-50 fix");
  const stateText = state(row("ecfx-50", "simple"));
  const f = await replayFixture(t, { diary, state: stateText });
  const a = await f.open();
  await a.input("/run-day");
  assert.equal(f.ctx.model.id, "qwen4-max");
  assert.match(await a.watch(), /Watching/);
  assert.equal(a.call("anything", "worker", "custom/model", "brief", "v1-call"), undefined);
  assert.deepEqual(f.outcomes, []);
  const wake = { message: { role: "custom", customType: "pi-sub", content:
    "[pi-sub] #1 worker (custom) done in 1m0s · anything\nresult: /tmp/nope/result.md   activity: /tmp/nope/events.jsonl" } };
  assert.equal(a.handlers.message_end(wake), undefined);
  assert.deepEqual(f.outcomes, []);
});

test("v2 wake decisions: persistent duplicates, wait actionables, obligations, errors and idle suppression", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-queue-wake2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "diary"), { recursive: true });
  const paths = { today, diary: join(root, "diary", `${today}.md`), runState: join(root, `${today}.md`),
    seen: join(root, "seen"), playbook: "", slack: "", recheckMarker: join(root, "check"),
    obligations: join(root, "obligations.jsonl"), obligationsMarker: join(root, `${today}.obligations`) };
  writeFileSync(paths.diary, plan("- [ ] ECFX-11 fix"));
  writeFileSync(paths.runState, state(row("ecfx-11") + " | waiting=approval"));
  let v2 = true, stdout = "";
  const wakes: string[] = [], notes: string[] = [], notices: string[] = [], suppressed: number[] = [];
  const watcher = new DayWatcher({ paths: () => paths, v2: () => v2, idle: () => true,
    suppressed: () => suppressed.push(1), holdsLock: () => true, listInbox: () => [],
    wake: (s: string) => wakes.push(s), note: (s: string) => notes.push(s), notify: (m: string) => notices.push(m),
    friction() {}, lidAndGraphics: async () => ({ lid: "", systemstate: "" }),
    changes: async () => ({ code: 0, stdout, stderr: "" }) });
  const event = { kind: "comment", ticket: "ECFX-11", url: "u", at: "t1", summary: "first" };
  stdout = JSON.stringify(event);
  await watcher.checkEvents();
  await watcher.checkEvents();
  assert.equal(wakes.length, 1);
  assert.equal(suppressed.length, 1);
  stdout = "";
  await watcher.checkEvents();
  stdout = JSON.stringify(event);
  await watcher.checkEvents();
  assert.equal(wakes.length, 1, "duplicate remains known after an empty tick");
  assert.equal(suppressed.length, 2);

  stdout = JSON.stringify({ ...event, kind: "approved", at: "t2", summary: "approved" });
  await watcher.checkEvents();
  assert.equal(wakes.length, 2);
  assert.match(wakes.at(-1)!, /waiting on approval/);
  writeFileSync(paths.runState, state(row("ecfx-11") + " | waiting=approval | check=2099-01-01"));
  stdout = JSON.stringify({ ...event, kind: "approved", at: "t3", summary: "approved later" });
  await watcher.checkEvents();
  assert.equal(wakes.length, 2);
  assert.equal(notes.length, 1);

  writeFileSync(paths.runState, state(row("ecfx-11")));
  writeFileSync(paths.obligations, JSON.stringify({ type: "add", id: "O-1", key: "ECFX-11", action: "follow up",
    owner: "user", trigger: "event:comment:ECFX-11", created: today }) + "\n");
  stdout = JSON.stringify({ ...event, at: "t4", summary: "obligation" });
  await watcher.checkEvents();
  await watcher.checkEvents();
  assert.equal(wakes.length, 4, "matched obligations are never duplicate-suppressed");
  stdout = `broken\n${JSON.stringify({ ...event, at: "t5", summary: "valid" })}`;
  await watcher.checkEvents();
  assert.equal(wakes.length, 5);
  assert.ok(notices.some(n => /unreadable event/.test(n)));

  v2 = false;
  writeFileSync(paths.obligations, "");
  stdout = JSON.stringify({ ...event, at: "t6", summary: "v1" });
  await watcher.checkEvents();
  await watcher.checkEvents();
  assert.equal(wakes.length, 7, "v1 keeps duplicate wakes unchanged");
  assert.equal(suppressed.length, 2);

  v2 = true;
  writeFileSync(paths.runState, state(row("ecfx-11") + " | waiting=approval"));
  let inbox = ["20260101T090000-ECFX-11-aaaa.md"];
  const deps = (listInbox: () => string[]) => ({ paths: () => paths, v2: () => true, idle: () => true,
    suppressed: () => suppressed.push(1), holdsLock: () => true, listInbox,
    wake: (s: string) => wakes.push(s), note: (s: string) => notes.push(s), notify() {}, friction() {},
    lidAndGraphics: async () => ({ lid: "", systemstate: "" }), changes: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const pendingBusy = new DayWatcher(deps(() => inbox));
  assert.equal(pendingBusy.checkBusy(1, { turnRunning: false, userWrote: false }), null);
  assert.match(pendingBusy.checkBusy(600001, { turnRunning: false, userWrote: false })!, /daily-idle/);
  inbox = [];
  const busy = new DayWatcher(deps(() => inbox));
  assert.equal(busy.checkBusy(1, { turnRunning: false, userWrote: false }), null);
  assert.equal(busy.checkBusy(600001, { turnRunning: false, userWrote: false }), null);
  assert.equal(suppressed.length, 3);
  writeFileSync(paths.obligations, "not json\n");
  assert.match(busy.checkBusy(1200001, { turnRunning: false, userWrote: false })!, /daily-idle/);
  const dueBusy = new DayWatcher(deps(() => []));
  writeFileSync(paths.obligations, JSON.stringify({ type: "add", id: "O-2", key: "ECFX-11", action: "answer",
    owner: "main", trigger: `date:${today}`, created: today }) + "\n");
  assert.equal(dueBusy.checkBusy(1, { turnRunning: false, userWrote: false }), null);
  assert.match(dueBusy.checkBusy(600001, { turnRunning: false, userWrote: false })!, /daily-idle/);

  const seed = new DayWatcher(deps(() => []));
  writeFileSync(paths.obligations, "");
  seed.seedPlan();
  writeFileSync(paths.diary, plan("- [ ] ECFX-11 edited"));
  assert.match(seed.checkPlan(false)!, /changed/);
});

test("pause, priority, external ownership and unread plan edits gate both modes", () => {
  const diary = plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix", "- [ ] audit <!-- p1 -->");
  const base = state(row("ecfx-11"), row("ecfx-12"), row("p1")).replace("max_agents: 2", "max_agents: 3");
  const input: QueueInput = { ...fixture, diary, state: base };
  const labelsOf = (mode: "v1" | "v2", over: Partial<QueueInput> = {}) =>
    reconcileQueue({ ...input, mode, ...over }).eligible.map(c => c.label);
  for (const mode of ["v1", "v2"] as const) {
    assert.deepEqual(labelsOf(mode), ["ECFX-11", "ECFX-12", "P1"]);
    const pausedAll = reconcileQueue({ ...input, mode, state: base.replace("priority: -", "priority: -\npause: all") });
    assert.deepEqual(pausedAll.eligible, []);
    assert.ok(pausedAll.candidates.every(c => c.blocked === "paused"));
    assert.equal(pausedAll.idle, true);
    assert.deepEqual(labelsOf(mode, { state: base.replace("priority: -", "priority: -\npause: ecfx-12") }), ["ECFX-11", "P1"]);
    assert.match(reconcileQueue({ ...input, mode, state: base.replace("priority: -", "priority: -\npause: ecfx-99") }).error, /pause/);
    assert.deepEqual(labelsOf(mode, { state: base.replace("priority: -", "priority: ecfx-12") }), ["ECFX-12"]);
    const external = base.replace(row("ecfx-11"), row("ecfx-11").replace("owner=main", "owner=external:ECFX-11"));
    assert.deepEqual(labelsOf(mode, { state: external }), ["ECFX-12", "P1"]);
    const disputed = reconcileQueue({ ...input, mode, provisional: state(row("ecfx-11").replace("owner=main", "owner=external:ECFX-11")) });
    assert.equal(disputed.candidates.find(c => c.key === "ecfx-11")?.reason, "reservation conflict");
    assert.deepEqual(disputed.eligible.map(c => c.label), ["ECFX-12", "P1"]);
    const edited = diary.replace("ECFX-12 fix", "ECFX-12 changed fix");
    const after = reconcileQueue({ ...input, mode, diary: edited, observedPlan: diary });
    assert.match(after.candidates.find(c => c.key === "ecfx-12")!.actionBlock, /plan changed/);
    assert.deepEqual(after.eligible.map(c => c.label), ["ECFX-11", "P1"]);
  }
  const reviewRow = row("dashboard-7", "review").replace("class=auto", "class=review")
    .replace("mr=-", "mr=ecfx/ecfx-dashboard!7") + ` | sha=${"a".repeat(40)}`;
  const reviewDiary = plan("- [ ] review [dashboard!7](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/7)");
  assert.equal(reconcileQueue({ ...fixture, diary: reviewDiary, state: state(reviewRow), mode: "v1" }).eligible[0].label, "DASHBOARD-7");
  assert.deepEqual(reconcileQueue({ ...fixture, diary: reviewDiary, state: state(reviewRow), mode: "v2" }).eligible, []);
  const noStage = state(row("ecfx-11").replace(" | stage=simple", ""));
  assert.equal(reconcileQueue({ ...fixture, diary: plan("- [ ] ECFX-11 fix"), state: noStage, mode: "v1" }).eligible[0].label, "ECFX-11");
  assert.deepEqual(reconcileQueue({ ...fixture, diary: plan("- [ ] ECFX-11 fix"), state: noStage, mode: "v2" }).eligible, []);
});

test("v2 replay: pause, priority, external, recent edits and stale decisions fail closed", async t => {
  const diary = plan("- [ ] ECFX-90 fix", "- [ ] ECFX-91 fix", "- [ ] ECFX-92 fix");
  const base = state(row("ecfx-90"), row("ecfx-91"), row("ecfx-92")).replace("max_agents: 2", "max_agents: 5");
  const f = await replayFixture(t, { worker: true, diary, state: base });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  const release = (id: string) => a.handlers.tool_result({ toolName: "subagent", toolCallId: id, input: {}, isError: true, details: {} }, f.ctx);
  const launch = (label: string, id: string) => a.call(label, "worker", v2Defaults.worker, "brief", id);
  const act = (command: string) => a.handlers.tool_call({ toolName: "bash", toolCallId: `act-${command}`, input: { command } }, f.ctx);

  let currentDiary = diary.replace("ECFX-90 fix", "ECFX-90 edited");
  f.writeDiary(currentDiary);
  assert.match(launch("ECFX-90", "e1").reason, /plan changed/);
  a.read(undefined, true);
  assert.match(launch("ECFX-90", "e2").reason, /plan changed/);
  a.read("<not the plan>", false);
  assert.match(launch("ECFX-90", "e3").reason, /plan changed/);
  a.read();
  assert.equal(launch("ECFX-90", "e4"), undefined);
  release("e4");

  f.writeState(base.replace("priority: -", "priority: -\npause: all"));
  assert.match(launch("ECFX-91", "p1").reason, /paused/);
  assert.match(act("# daily-action ecfx-91").reason, /infer cancellation/);
  assert.match(act("decide add --key ecfx-91 --question Q?").reason, /paused/);
  assert.match(act("# daily-action").reason, /Use # daily-action/);
  assert.match(act("# daily-action ecfx-91 D-7 extra").reason, /Use # daily-action/);
  f.writeState(base.replace("priority: -", "priority: -\npause: ecfx-90"));
  assert.match(launch("ECFX-90", "p2").reason, /paused/);
  assert.equal(launch("ECFX-91", "p3"), undefined);
  release("p3");

  f.writeState(base.replace("priority: -", "priority: ecfx-92"));
  assert.match(launch("ECFX-91", "r1").reason, /priority lock/);
  assert.equal(launch("ECFX-92", "r2"), undefined);
  release("r2");

  f.writeState(base.replace(row("ecfx-91"), row("ecfx-91").replace("owner=main", "owner=external:ECFX-91")));
  assert.match(launch("ECFX-91", "x1").reason, /external/);
  assert.match(act("# daily-action ecfx-91").reason, /external/);
  f.writeState(base);

  let card = ["---", "id: D-7", "key: ECFX-91", "status: answered", "---", "## Question", "Approve?",
    "## Answer", "1 — The agent proceeds"].join("\n");
  const cardPath = join(f.root, "D-7.md");
  writeFileSync(cardPath, card + "\n");
  const decisionAction = "# daily-action ecfx-91 D-7\ngit status --short";
  assert.match(act(decisionAction).reason, /Stale or unverified decision/);
  a.bash("decide show D-7", true, card);
  assert.match(act(decisionAction).reason, /Stale or unverified decision/);
  a.bash("decide show D-7", false, "wrong output");
  assert.match(act(decisionAction).reason, /Stale or unverified decision/);
  assert.equal(a.bash("decide show D-7", false, card), undefined);
  assert.equal(act(decisionAction), undefined);

  f.writeState(base.replace("priority: -", "priority: -\npause: ecfx-91"));
  assert.match(act(decisionAction).reason, /infer cancellation/);
  f.writeState(base);
  currentDiary = currentDiary.replace("ECFX-91 fix", "ECFX-91 changed");
  f.writeDiary(currentDiary);
  assert.match(act(decisionAction).reason, /plan changed/);
  a.read();
  assert.match(act(decisionAction).reason, /Stale or unverified decision/);
  assert.equal(a.bash("decide show D-7", false, card), undefined);
  assert.equal(act(decisionAction), undefined);
  card = card.replace("The agent proceeds", "The agent stops after all");
  writeFileSync(cardPath, card + "\n");
  assert.match(act(decisionAction).reason, /Stale or unverified decision/);
  a.bash("decide show D-7", false, card);
  assert.equal(act(decisionAction), undefined);

  assert.equal(launch("ECFX-90", "live"), undefined);
  f.writeState(base.replace("priority: -", "priority: -\npause: all"));
  assert.match(launch("ECFX-91", "new").reason, /paused/);
  const saved = f.entries.filter(e => e.customType === "daily-queue").at(-1).data;
  assert.ok(saved.reservations.some((r: any) => r.call === "live"), "pause never drops a running reservation");
});

test("v1 replay enforces daily eligibility while keeping review, planning and unrelated work", async t => {
  const reviewRow = row("dashboard-7").replace("class=auto", "class=review")
    .replace("mr=-", "mr=ecfx/ecfx-dashboard!7") + ` | sha=${"a".repeat(40)}`;
  const planRow = row("ecfx-101").replace(" | stage=simple", "");
  const diary = plan("- [ ] review [dashboard!7](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/7)",
    "- [ ] ECFX-101 plan approach");
  const base = state(reviewRow, planRow).replace("max_agents: 2", "max_agents: 3");
  const f = await replayFixture(t, { diary, state: base });
  const a = await f.open();
  await a.input("/run-day");
  assert.equal(f.ctx.model.id, "qwen4-max");
  assert.match(await a.watch(), /Watching/);
  const release = (id: string) => a.handlers.tool_result({ toolName: "subagent", toolCallId: id, input: {}, isError: true, details: {} }, f.ctx);
  const act = (command: string) => a.handlers.tool_call({ toolName: "bash", toolCallId: `act-${command}`, input: { command } }, f.ctx);

  assert.equal(a.call("DASHBOARD-7", "worker", "custom/model", "review brief", "rev1"), undefined);
  release("rev1");
  const pausedReview = base.replace("priority: -", "priority: -\npause: dashboard-7");
  f.writeState(pausedReview);
  assert.match(a.call("DASHBOARD-7", "worker", "custom/model", "review brief", "rev2").reason, /paused/);
  assert.equal(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app1"), undefined);
  release("app1");

  f.writeState(base.replace("priority: -", "priority: -\npause: all"));
  assert.match(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app2").reason, /paused/);
  assert.match(a.call("DASHBOARD-7", "worker", "custom/model", "review brief", "rev3").reason, /paused/);
  assert.match(act("# daily-action ecfx-101").reason, /paused/);
  assert.match(a.call("anything", "worker", "custom/model", "brief", "u1").reason, /pause: all/);
  assert.match(a.call("security-lens", "security-compliance-reviewer", "custom/model", "brief", "u2").reason, /pause: all/);

  const currentDiary = diary.replace("ECFX-101 plan approach", "ECFX-101 edited approach");
  f.writeState(pausedReview);
  f.writeDiary(currentDiary);
  assert.match(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app3").reason, /plan changed/);
  a.read(undefined, true);
  assert.match(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app4").reason, /plan changed/);
  a.read();
  assert.equal(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app5"), undefined);
  release("app5");

  f.writeState(base.replace("priority: -", "priority: ecfx-101"));
  assert.match(a.call("DASHBOARD-7", "worker", "custom/model", "review brief", "rev4").reason, /priority lock/);
  assert.equal(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app6"), undefined);
  release("app6");

  f.writeState(base.replace(planRow, planRow.replace("owner=main", "owner=external:ECFX-101")));
  assert.match(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app7").reason, /external/);
  assert.equal(a.call("DASHBOARD-7", "worker", "custom/model", "review brief", "rev5"), undefined);
  release("rev5");

  f.writeState(base);
  f.writeDiary(currentDiary.replace("- [ ] ECFX-101 edited approach\n", ""));
  assert.match(a.call("ECFX-101-approach", "researcher", "custom/model", "approach brief", "app8").reason, /plan changed/);
});

test("diary-links success never acknowledges an unread plan edit", async t => {
  const diary = plan("- [ ] ECFX-90 fix");
  const f = await replayFixture(t, { diary, state: state(row("ecfx-90")) });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  const launch = (id: string) => a.call("ECFX-90", "worker", v2Defaults.bounded, "brief", id);
  f.writeDiary(diary.replace("ECFX-90 fix", "ECFX-90 edited"));
  assert.match(launch("d1").reason, /plan changed/);
  // diary-links rewrites the file atomically and prints nothing: no success form shows the plan.
  for (const command of ["diary-links --help", "diary-links", "bin/diary-links", "true; diary-links --check"])
    a.bash(command);
  assert.match(launch("d2").reason, /plan changed/);
  a.read();
  assert.equal(launch("d3"), undefined);
});

test("v1 unknown labels fail closed on pause:all and queue errors", async t => {
  const diary = plan("- [ ] ECFX-50 fix");
  const base = state(row("ecfx-50"));
  const f = await replayFixture(t, { diary, state: base });
  const a = await f.open();
  await a.input("/run-day");
  await a.watch();
  assert.equal(a.call("unrelated", "worker", "custom/model", "brief", "u1"), undefined);
  f.writeState(base.replace("priority: -", "priority: -\nPause: all"));
  assert.match(a.call("unrelated", "worker", "custom/model", "brief", "u2").reason, /pause: all/);
  assert.match(a.call("ECFX-50", "worker", "custom/model", "brief", "u3").reason, /paused/);
  f.writeState(base.replace("max_agents: 2", "max_agents: ?"));
  assert.match(a.call("unrelated", "worker", "custom/model", "brief", "u4").reason, /max_agents/);
  f.writeState(base);
  assert.equal(a.call("unrelated", "worker", "custom/model", "brief", "u5"), undefined);
});

test("decide add --key=KEY is guarded like --key KEY", async t => {
  const diary = plan("- [ ] ECFX-91 fix");
  const base = state(row("ecfx-91"));
  const f = await replayFixture(t, { diary, state: base });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  const act = (command: string) => a.handlers.tool_call({ toolName: "bash", toolCallId: `act-${command}`, input: { command } }, f.ctx);
  assert.equal(act("decide add --key=ecfx-91 --question Q?"), undefined);
  f.writeState(base.replace("priority: -", "priority: -\npause: ecfx-91"));
  for (const command of ["decide add --key=ecfx-91 --question Q?", 'decide add --key="ecfx-91" --question Q?',
    "decide add --key ecfx-91 --question Q?"])
    assert.match(act(command).reason, /paused/);
});

test("decide show acknowledges status: answered from frontmatter only", async t => {
  const diary = plan("- [ ] ECFX-91 fix");
  const f = await replayFixture(t, { diary, state: state(row("ecfx-91")) });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  const act = (command: string) => a.handlers.tool_call({ toolName: "bash", toolCallId: `act-${command}`, input: { command } }, f.ctx);
  const cardPath = join(f.root, "D-8.md");
  const pending = ["---", "id: D-8", "key: ECFX-91", "status: pending", "---", "## Question", "Approve?",
    "## Answer", "status: answered", "1 — The agent proceeds"].join("\n");
  writeFileSync(cardPath, pending + "\n");
  assert.equal(a.bash("decide show D-8", false, pending), undefined);
  assert.match(act("# daily-action ecfx-91 D-8").reason, /Stale or unverified decision/);
  const answered = pending.replace("status: pending", "status: answered");
  writeFileSync(cardPath, answered + "\n");
  assert.equal(a.bash("decide show D-8", false, answered), undefined);
  assert.equal(act("# daily-action ecfx-91 D-8"), undefined);
});

test("pause header tolerates case and leading whitespace; pauseAll is exposed", () => {
  for (const header of ["Pause: all", "  pause: all", "\tPAUSE: ALL", " pause: All "]) {
    const q = reconcileQueue({ ...fixture, state: fixture.state.replace("priority: -", `priority: -\n${header}`) });
    assert.equal(q.pauseAll, true, header);
    assert.deepEqual(q.eligible, []);
    assert.ok(q.candidates.every(c => c.blocked === "paused"));
  }
  assert.equal(reconcileQueue(fixture).pauseAll, false);
  const perKey = reconcileQueue({ ...fixture, state: fixture.state.replace("priority: -", "priority: -\nPause: ECFX-12") });
  assert.equal(perKey.pauseAll, false);
  assert.deepEqual(perKey.eligible.map(c => c.label), ["ECFX-11", "P1"]);
  assert.match(reconcileQueue({ ...fixture, state: fixture.state.replace("priority: -", "priority: -\nPause: ecfx-99") }).error, /pause/);
  assert.match(reconcileQueue({ ...fixture, state: fixture.state.replace("priority: -", "priority: -\npause: all\nPause: all") }).error, /pause/);
});

test("v2 watcher reconciliation uses the live model pool before the first prompt", async t => {
  const diary = plan("- [ ] ECFX-80 simple fix");
  const f = await replayFixture(t, { worker: true, diary, state: state(row("ecfx-80")) });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    await a.watch();
    mock.timers.tick(30_000);
    await new Promise(resolve => setImmediate(resolve));
    const idle = f.sent.find(m => m.content.startsWith("[daily-idle]"));
    assert.ok(idle, "watcher nudged on the first tick");
    assert.match(idle.content, /ecfx-80: dispatch next/);
    assert.doesNotMatch(idle.content, /no live worker/);
  } finally {
    mock.timers.reset();
    a.close();
  }
});

test("v2 watcher reconciliation follows an empty live model pool instead of a stale pool", async t => {
  const diary = plan("- [ ] ECFX-81 simple fix");
  const f = await replayFixture(t, { worker: true, diary, state: state(row("ecfx-81")) });
  const a = await f.open();
  await a.input("/run-day --v2");
  await a.input("go ahead");
  const sections: any = {};
  a.handlers.before_agent_start({ systemPromptOptions: { sections } }, f.ctx);
  assert.match(sections.daily_queue, /ECFX-81: next/);
  f.ctx.scopedModels = [];
  f.ctx.model = undefined;
  a.handlers.before_agent_start({ systemPromptOptions: { sections } }, f.ctx);
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    await a.watch();
    mock.timers.tick(30_000);
    await new Promise(resolve => setImmediate(resolve));
    const idle = f.sent.find(m => m.content.startsWith("[daily-idle]"));
    assert.ok(idle, "watcher nudged with the current empty pool");
    assert.match(idle.content, /no live worker/);
    assert.doesNotMatch(idle.content, /dispatch next/);
  } finally {
    mock.timers.reset();
    a.close();
  }
});

test("later-guard block releases an admitted work reservation", async t => {
  const diary = plan("- [ ] ECFX-90 simple fix");
  const f = await replayFixture(t, { worker: true, diary, state: state(row("ecfx-90")) });
  const a = await f.open();
  try {
    await a.input("/run-day --v2");
    await a.input("go ahead");
    await a.watch();
    assert.equal(a.call("ECFX-90", "worker", v2Defaults.worker, "brief", "work-call"), undefined);
    a.handlers.tool_execution_end({ toolName: "subagent", toolCallId: "work-call", isError: true }, f.ctx);
    assert.equal(a.call("ECFX-90", "worker", v2Defaults.worker, "brief", "work-call-2"), undefined,
      "the blocked work call released its reservation and slot");
    a.result("work-call-2", "job-ok");
    assert.equal(f.outcomes.filter(o => o.kind === "dispatch").length, 1);
  } finally {
    a.close();
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { claimDay, dayControl, parseRunDayFlags, saveControl, type RunSegmentEvent } from "./mode.ts";
import { defaults, v2Defaults } from "./models.ts";
import daily from "./index.ts";

test("only raw human run-day input selects a mode", () => {
  assert.deepEqual(parseRunDayFlags("/run-day --v2 --dry", "interactive"), { mode: "v2", dry: true, args: [] });
  assert.deepEqual(parseRunDayFlags("/run-day --v1 resume updated", "rpc"), { mode: "v1", dry: false, args: ["resume", "updated"] });
  assert.deepEqual(parseRunDayFlags("/run-day", "interactive"), { mode: undefined, dry: false, args: [] });
  assert.equal(parseRunDayFlags("/run-day --v2", "extension"), null);
  assert.equal(parseRunDayFlags("do /run-day --v2", "interactive"), null);
  assert.throws(() => parseRunDayFlags("/run-day --v1 --v2", "interactive"));
  assert.throws(() => parseRunDayFlags("/run-day --dry --dry", "interactive"));
  assert.throws(() => parseRunDayFlags("/run-day --v3", "interactive"));
});

const today = "2026-01-01";
const handled = { action: "handled" };
function fixture(t: import("node:test").TestContext, extraModels: string[] = []) {
  const stateDir = mkdtempSync(join(tmpdir(), "daily-mode-"));
  const old = { ...process.env };
  const env = { HOME: stateDir, PATH: stateDir, DOTFILES_DIR: stateDir, WIKI_DIR: stateDir, DECISIONS_DIR: stateDir,
    RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: stateDir, PI_SUB_STATE_DIR: stateDir };
  Object.assign(process.env, env);
  delete process.env.PI_SUBAGENT;
  const stops: Function[] = [];
  t.after(() => {
    for (const stop of stops) stop();
    for (const key of [...Object.keys(env), "PI_SUBAGENT"]) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    rmSync(stateDir, { recursive: true, force: true });
  });
  const file = (suffix: string) => join(stateDir, `${today}.${suffix}`);
  const events: RunSegmentEvent[] = [];
  const sent: string[] = [], changes: string[] = [], notes: string[] = [];
  const models = [...new Set([defaults.orchestrator, v2Defaults.orchestrator, ...extraModels])].map(full => {
    const [provider, id] = full.split("/");
    return { provider, id };
  });
  const open = async (session = "one", reason = "startup") => {
    const handlers: Record<string, Function[]> = {};
    let tool: any, update: any;
    const ctx = { sessionManager: { getSessionId: () => session, getBranch: () => events.map(data => ({ type: "custom", customType: "daily-segment", data })) }, ui: { notify: (text: string) => notes.push(text) },
      modelRegistry: { getAvailable: () => models }, scopedModels: [{ model: models[1] }], model: models[0],
      isIdle: () => true, hasPendingMessages: () => false, allow: true, onSelect: () => {} };
    daily({
      on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); },
      registerTool(def: any) { tool = def; }, registerCommand(_: string, def: any) { update = def.handler; }, registerEntryRenderer() {},
      appendEntry(name: string, data: RunSegmentEvent) { if (name === "daily-segment") events.push(data); },
      events: { emit(name: string, data: RunSegmentEvent) { assert.equal(name, "daily:segment"); assert.equal(data, events.at(-1)); } },
      setModel(model: typeof ctx.model) { changes.push(model.id); if (ctx.allow) ctx.model = model; ctx.onSelect(); return ctx.allow; },
      setThinkingLevel(level: string) { changes.push(level); }, sendUserMessage(text: string) { sent.push(text); },
    } as never);
    const close = () => handlers.session_shutdown[0]();
    stops.push(close);
    await handlers.session_start[0]({ reason }, ctx);
    const input = (text: string, source = "interactive") => handlers.input[0]({ text, source }, ctx);
    const watch = async (action = "start") => (await tool.execute("test", { action })).content[0].text;
    return { ctx, input, watch, close, handlers, update: () => update("", { ...ctx, reload: close }) };
  };
  return { open, events, changes, notes, file, sent, stateDir, models, control: () => dayControl({ stateDir, today }, "one") };
}

test("dry preview, untrusted flags and failed selection never claim or start watching", async t => {
  const f = fixture(t);
  writeFileSync(f.file("pre-run.md"), "- key | owner=external:key\n");
  const a = await f.open();
  assert.deepEqual(await a.input("/run-day --v2 --dry"), handled);
  assert.match(f.notes[0], /worker .*missing.*planner .*missing[\s\S]*excluded.*key/);
  assert.deepEqual(await a.input("/run-day --v2", "extension"), handled);
  assert.deepEqual(f.changes, []);
  assert.deepEqual(readdirSync(f.stateDir), [`${today}.pre-run.md`]);
  writeFileSync(f.file("md"), "# day");
  a.ctx.allow = false;
  assert.deepEqual(await a.input("/run-day --v2"), handled);
  f.models.pop();
  assert.deepEqual(await a.input("/run-day --v2"), handled);
  assert.match(await a.watch(), /Not started/);
  assert.ok(!existsSync(f.file("owner")) && !existsSync(f.file("pi-mode")));
  assert.deepEqual(f.events, []);
});

test("one owner through triage, reload, automatic update, resume, rollback and end", async t => {
  const f = fixture(t);
  const a = await f.open();
  assert.equal((await a.input("/run-day --v2")).text, "/run-day");
  const first = f.control()!;
  assert.equal(first.profile, v2Defaults.orchestrator);
  assert.match(await a.watch(), /No run state/);
  const files = { md: "- key | agent=job | round=review\n- side | owner=external:side\n", seen: "i pending", "pre-run.md": "- side | owner=external:side" };
  for (const [suffix, content] of Object.entries(files)) writeFileSync(f.file(suffix), content);
  assert.match(await a.watch(), /Watching:/);
  const b = await f.open("two");
  for (const text of ["/start-day", "/run-day", "/run-day --v1", "/run-day --v2", "/end-day"]) assert.deepEqual(await b.input(text), handled);
  await b.update();
  assert.match(await b.watch(), /Not started/);
  b.close();
  assert.ok(existsSync(join(f.stateDir, "watch.lock")));
  await a.update();
  const reload = await f.open("one", "reload");
  assert.deepEqual(f.sent, ["/run-day resume updated"]);
  await reload.input(f.sent[0], "extension");
  assert.match(await reload.watch("status"), /^Watching/);
  reload.close();
  const resumed = await f.open("one", "resume");
  await resumed.input("/run-day resume");
  assert.equal(f.control()?.segment, first.segment);
  resumed.ctx.allow = false;
  assert.deepEqual(await resumed.input("/run-day --v1"), handled);
  resumed.ctx.allow = true;
  resumed.ctx.isIdle = () => false;
  assert.deepEqual(await resumed.input("/run-day --v1"), handled);
  resumed.ctx.isIdle = () => true;
  assert.equal(f.control()?.segment, first.segment);
  await resumed.input("/run-day --v1");
  assert.equal(f.control()?.mode, "v1");
  assert.notEqual(f.control()?.segment, first.segment);
  assert.match(await resumed.watch("status"), /^Watching/);
  for (const toolName of ["subagent", "subagent_stop"]) assert.ok(resumed.handlers.tool_call.at(-1)!({ toolName }).block);
  for (const [suffix, content] of Object.entries(files)) assert.equal(readFileSync(f.file(suffix), "utf8"), content);
  await resumed.input("/end-day yesterday");
  assert.ok(f.control());
  await resumed.input("/end-day");
  assert.equal(f.control(), undefined);
  assert.deepEqual(f.events.map(e => e.reason ?? e.action), ["start", "resume", "resume", "resume", "rollback", "start", "end-day"]);
  assert.ok(f.events.every(e => e.session === "one" && e.date === today));
});

test("ownership changes during model selection restore the old model without claiming", async t => {
  const f = fixture(t);
  const a = await f.open();
  a.ctx.onSelect = () => writeFileSync(f.file("owner"), "other\n");
  assert.deepEqual(await a.input("/run-day --v2"), handled);
  assert.equal(a.ctx.model, f.models[0]);
  assert.equal(readFileSync(f.file("owner"), "utf8"), "other\n");
  assert.ok(!existsSync(f.file("pi-mode")));
  assert.deepEqual(f.events, []);
});

test("failed reload cannot fall back, wake or claim; explicit rollback recovers", async t => {
  const f = fixture(t);
  const a = await f.open();
  await a.input("/run-day --v2");
  writeFileSync(f.file("md"), "# day");
  await a.watch();
  await a.update();
  f.models.pop();
  const reload = await f.open("one", "reload");
  assert.deepEqual(await reload.input("continue"), handled);
  assert.deepEqual(await reload.input("/run-day resume updated", "extension"), handled);
  assert.match(await reload.watch(), /Not started/);
  assert.ok(!existsSync(join(f.stateDir, "watch.lock")));
  assert.deepEqual(f.sent, []);
  assert.ok(!existsSync(f.file("pi-resume")), "failed update must not replay after rollback");
  assert.equal(f.control()?.mode, "v2");
  await reload.input("/run-day --v1");
  assert.equal(f.control()?.mode, "v1");
  assert.match(await reload.watch("status"), /^Watching/);
});

test("fresh v1 and malformed or stale markers fail closed", async t => {
  const f = fixture(t);
  const a = await f.open();
  await a.input("/run-day");
  assert.equal(f.control()?.mode, "v1");
  const saved = f.control();
  writeFileSync(f.file("md"), "# day");
  for (const raw of ["{", JSON.stringify({ ...saved, date: "2025-01-01" }), JSON.stringify({ ...saved, mode: "other" })]) {
    writeFileSync(f.file("pi-mode"), raw);
    assert.deepEqual(await a.input("/run-day --v2"), handled);
    assert.match(await a.watch(), /Not started/);
    assert.equal(readFileSync(f.file("pi-mode"), "utf8"), raw);
  }
  assert.equal(f.events.length, 1);
});

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
const segId = "12345678-1234-1234-1234-123456789abc";
const deadMarker = (pid: number) => ({ version: 1, date: today, session: "dead", mode: "v2", profile: v2Defaults.orchestrator, segment: segId, pid, watching: false });

test("dry preview stays inert under a live foreign owner", async t => {
  const f = fixture(t);
  const foreign = { ...deadMarker(process.pid), session: "other", mode: "v1", profile: defaults.orchestrator, segment: segId };
  writeFileSync(f.file("owner"), "other\n");
  writeFileSync(f.file("pi-mode"), `${JSON.stringify(foreign)}\n`);
  const a = await f.open("one");
  assert.equal(await a.input("/run-day --dry"), undefined, "v1 dry passes through without dayControl throw");
  assert.ok(!f.notes.some(n => /run-day:/.test(n)), "no config error notification");
  assert.deepEqual(await a.input("/run-day --v2 --dry"), handled);
  assert.ok(!f.notes.some(n => /run-day:/.test(n)));
  assert.equal(readFileSync(f.file("owner"), "utf8"), "other\n");
  assert.equal(readFileSync(f.file("pi-mode"), "utf8"), `${JSON.stringify(foreign)}\n`);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.sent, []);
});

test("saveControl re-verifies ownership and fails closed when another session wins the claim", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "daily-save-control-"));
  const sub = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  t.after(() => { if (sub === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = sub; rmSync(stateDir, { force: true, recursive: true }); });
  const p = { stateDir, today };
  const ownerF = join(stateDir, `${today}.owner`), markerF = join(stateDir, `${today}.pi-mode`);
  writeFileSync(ownerF, "dead\n");
  writeFileSync(markerF, JSON.stringify(deadMarker(deadPid())));
  claimDay(p, "one");
  const control = { ...deadMarker(process.pid), session: "one", mode: "v1", profile: defaults.orchestrator, segment: segId };
  writeFileSync(ownerF, "other\n");
  assert.throws(() => saveControl(p, control), /ownership changed/);
  writeFileSync(ownerF, "one\n");
  saveControl(p, control);
  assert.equal(dayControl(p, "one")?.segment, segId);
});

test("claimDay serializes takeover with a claim lock, fails closed on live holders and recovers dead ones", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "daily-claim-lock-"));
  const sub = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  t.after(() => { if (sub === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = sub; rmSync(stateDir, { force: true, recursive: true }); });
  const p = { stateDir, today };
  const ownerF = join(stateDir, `${today}.owner`), markerF = join(stateDir, `${today}.pi-mode`), lockF = `${ownerF}.claim`;
  writeFileSync(ownerF, "dead\n");
  writeFileSync(markerF, JSON.stringify(deadMarker(deadPid())));
  writeFileSync(lockF, `${process.pid}\n`);
  assert.throws(() => claimDay(p, "one"), /claim in progress/);
  assert.equal(readFileSync(ownerF, "utf8"), "dead\n");
  writeFileSync(lockF, `${deadPid()}\n`);
  claimDay(p, "one");
  assert.equal(readFileSync(ownerF, "utf8"), "one\n");
  assert.ok(!existsSync(lockF));
});

test("dead foreign owner: prior marker returned and claim replaces owner; live, watched, malformed or ambiguous stay blocked", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "daily-dead-"));
  const sub = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  t.after(() => { if (sub === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = sub; rmSync(stateDir, { recursive: true, force: true }); });
  const p = { stateDir, today };
  const ownerF = join(stateDir, `${today}.owner`), markerF = join(stateDir, `${today}.pi-mode`);
  const put = (pid: number, owner = "dead") => { writeFileSync(ownerF, `${owner}\n`); writeFileSync(markerF, JSON.stringify(deadMarker(pid))); };
  put(deadPid());
  assert.equal(dayControl(p, "one")?.session, "dead", "prior dead marker returned for reconciliation");
  claimDay(p, "one");
  assert.equal(readFileSync(ownerF, "utf8"), "one\n", "stale owner atomically replaced");
  put(process.pid);
  assert.throws(() => dayControl(p, "one"), /Another session owns/);
  assert.throws(() => claimDay(p, "one"), /Another session owns/);
  put(deadPid());
  writeFileSync(join(stateDir, "watch.lock"), JSON.stringify({ pid: process.pid, session: "watcher" }));
  assert.throws(() => dayControl(p, "one"), /already watching/);
  rmSync(join(stateDir, "watch.lock"));
  writeFileSync(markerF, "{");
  assert.throws(() => dayControl(p, "one"), /Invalid or stale/);
  put(deadPid(), "someoneelse");
  assert.throws(() => dayControl(p, "one"), /Invalid or stale/, "owner/marker session ambiguity blocks");
});

test("typed run-day takes over a dead owner's day as a new segment, ending the prior one", async t => {
  const f = fixture(t);
  writeFileSync(f.file("owner"), "dead\n");
  writeFileSync(f.file("pi-mode"), JSON.stringify(deadMarker(deadPid())) + "\n");
  const b = await f.open("two");
  await b.input("/run-day");
  const control = dayControl({ stateDir: f.stateDir, today }, "two")!;
  assert.equal(control.session, "two");
  assert.equal(control.mode, "v2");
  assert.notEqual(control.segment, segId, "different session is never a resume");
  assert.equal(readFileSync(f.file("owner"), "utf8"), "two\n");
  assert.deepEqual(f.events.map(e => `${e.action}:${e.session}`), [`end:dead`, "start:two"]);
});

test("missing marker blocks plain/extension resume; explicit typed flag reconciles and clears it", async t => {
  const f = fixture(t);
  const a = await f.open();
  await a.input("/run-day --v2");
  a.close();
  rmSync(f.file("pi-mode"));
  const b = await f.open("one", "reload");
  assert.ok(!existsSync(f.file("pi-mode")), "session_start never recreates/downgrades a missing marker");
  assert.deepEqual(await b.input("/run-day"), handled, "plain resume stays blocked");
  assert.deepEqual(await b.input("/run-day resume", "extension"), handled, "extension resume cannot reconcile");
  assert.equal((await b.input("/run-day --v1")).text, "/run-day");
  assert.equal(dayControl({ stateDir: f.stateDir, today }, "one")?.mode, "v1");
  assert.equal(await b.input("/run-day resume"), undefined, "missingMarker cleared after successful configure");
});

test("v2 profile is explicit and independent of v1 defaults", () => {
  assert.equal(v2Defaults.orchestrator, "opencode-go/deepseek-v4.1-flash");
  assert.equal(v2Defaults.bounded, v2Defaults.orchestrator);
  assert.equal(v2Defaults.worker, "opencode-go/muse-ember-1.1");
  assert.equal(v2Defaults.complex, v2Defaults.worker);
  assert.equal(v2Defaults.planner, "qwen-token-plan-individual/qwen4-max");
  assert.notEqual(v2Defaults.orchestrator, defaults.orchestrator);
});

test("v2 loads the shared daily-models file for every role and dry preview reflects it", async t => {
  const custom = {
    orchestrator: "custom/orch", worker: "custom/work", complex: "custom/deep", bounded: "custom/check", planner: "custom/plan",
    workerThinking: "medium", complexThinking: "max", boundedThinking: "low", routineThinking: "off", importantThinking: "high",
  };
  const f = fixture(t, [custom.orchestrator, custom.worker, custom.complex, custom.bounded, custom.planner]);
  mkdirSync(join(f.stateDir, "pi"), { recursive: true });
  writeFileSync(join(f.stateDir, "pi", "daily-models.json"), JSON.stringify(custom));
  mkdirSync(join(f.stateDir, "diary"), { recursive: true });
  writeFileSync(join(f.stateDir, "diary", `${today}.md`), "<!-- start-day:start -->\n- [ ] ECFX-11 fix\n<!-- start-day:end -->\n");
  writeFileSync(f.file("md"), [`# run-day ${today}`, "max_agents: 2", "priority: -",
    "- ecfx-11 | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=simple", "notes:"].join("\n"));
  const a = await f.open();
  const ids = [custom.orchestrator, custom.worker, custom.complex, custom.bounded, custom.planner].map(full => {
    const [provider, id] = full.split("/");
    return { provider, id };
  });
  a.ctx.scopedModels = ids.map(model => ({ model }));
  assert.deepEqual(await a.input("/run-day --v2 --dry"), handled);
  const dry = f.notes.at(-1)!;
  assert.match(dry, /orchestrator custom\/orch: available/);
  for (const [role, id] of Object.entries({ worker: "custom/work", complex: "custom/deep", bounded: "custom/check", planner: "custom/plan" }))
    assert.match(dry, new RegExp(`${role} ${id.replace("/", "\\/")}: available`));
  assert.match(dry, /ECFX-11: next · ticket worker custom\/work/);
  assert.ok(!existsSync(f.file("owner")) && !existsSync(f.file("pi-mode")));
  assert.deepEqual(f.events, []);

  await a.input("/run-day --v2");
  assert.equal(f.control()?.profile, custom.orchestrator);
  assert.equal(f.control()?.mode, "v2");
  assert.equal(a.ctx.model.id, "orch");
  const sections: Record<string, string> = {};
  a.handlers.before_agent_start[0]({ systemPromptOptions: { sections } }, a.ctx);
  assert.match(sections.daily_models, /implementation custom\/work:medium/);
  assert.match(sections.daily_models, /complex work, approach and retry custom\/deep:max/);
  assert.match(sections.daily_models, /bounded work, review rounds and children custom\/check:low/);
  assert.match(sections.daily_queue, /planner custom\/plan available/);

  await a.input("/run-day --v1");
  assert.equal(f.control()?.mode, "v1");
  assert.equal(f.control()?.profile, custom.orchestrator, "v1 also loads the shared file orchestrator");
});

test("v2 dry and startup reject invalid shared daily-models config without claiming", async t => {
  const f = fixture(t);
  mkdirSync(join(f.stateDir, "pi"), { recursive: true });
  writeFileSync(join(f.stateDir, "pi", "daily-models.json"), JSON.stringify({ planner: "bad/model:max" }));
  const a = await f.open();
  assert.deepEqual(await a.input("/run-day --v2 --dry"), handled);
  assert.match(f.notes.at(-1)!, /run-day: .*planner/);
  assert.deepEqual(await a.input("/run-day --v2"), handled);
  assert.match(f.notes.at(-1)!, /run-day: .*planner/);
  assert.ok(!existsSync(f.file("owner")) && !existsSync(f.file("pi-mode")));
  assert.deepEqual(f.events, []);
});

test("v2 marker stays valid when the configured orchestrator changes", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "daily-mode-profile-"));
  const sub = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  t.after(() => { if (sub === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = sub; rmSync(stateDir, { recursive: true, force: true }); });
  const p = { stateDir, today };
  const ownerF = join(stateDir, `${today}.owner`), markerF = join(stateDir, `${today}.pi-mode`);
  writeFileSync(ownerF, "one\n");
  writeFileSync(markerF, JSON.stringify({ ...deadMarker(deadPid()), session: "one", profile: "custom/orchestrator" }));
  assert.equal(dayControl(p, "one")?.profile, "custom/orchestrator");
  writeFileSync(markerF, JSON.stringify({ ...deadMarker(deadPid()), session: "one", profile: "custom/orchestrator:max" }));
  assert.throws(() => dayControl(p, "one"), /Invalid or stale/);
});

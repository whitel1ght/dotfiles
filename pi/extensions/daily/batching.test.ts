import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import daily from "./index.ts";
import { buildPacket } from "./advice.ts";
import { v2Defaults } from "./models.ts";
import { parseWakeDetails } from "../pi-sub/runtime.ts";
import { confirmPersistedWakes, deliverPending } from "../pi-sub/runtime.ts";
import { isDelivered, writeMeta, type Meta } from "../pi-sub/state.ts";

const today = "2026-01-01";
const plan = (...lines: string[]) => ["<!-- start-day:start -->", ...lines, "<!-- start-day:end -->"].join("\n");
const row = (key: string, extra = "") =>
  `- ${key} | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=simple${extra}`;
const state = (...rows: string[]) => [`# run-day ${today}`, "max_agents: 3", "priority: -", ...rows, "notes:"].join("\n");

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

type OpenOpts = { diary: string; state: string; roles?: string[] };

async function openDaily(t: test.TestContext, opts: OpenOpts) {
  const root = mkdtempSync(join(tmpdir(), "daily-batching-"));
  const old = { ...process.env };
  const roles = opts.roles ?? [];
  const env: Record<string, string> = {
    HOME: root, DOTFILES_DIR: root, WIKI_DIR: join(root, "wiki"), PATH: root, DECISIONS_DIR: root,
    RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: join(root, "run-day"), PI_SUB_STATE_DIR: join(root, "pi-sub"),
    PI_SUB_AGENTS_DIR: join(root, "roles"),
  };
  Object.assign(process.env, env);
  delete process.env.PI_SUBAGENT;
  mkdirSync(join(root, "wiki", "diary"), { recursive: true });
  mkdirSync(env.PI_SUB_AGENTS_DIR, { recursive: true });
  mkdirSync(env.RUN_DAY_STATE_DIR, { recursive: true });
  for (const role of roles) writeFileSync(join(env.PI_SUB_AGENTS_DIR, `${role}.md`), `---\ntools: read, grep, find, ls\n---\n${role} instructions`);
  const diaryPath = join(root, "wiki", "diary", `${today}.md`);
  const statePath = join(env.RUN_DAY_STATE_DIR, `${today}.md`);
  writeFileSync(diaryPath, opts.diary);
  writeFileSync(statePath, opts.state);

  const entries: any[] = [], outcomes: string[] = [], notices: string[] = [];
  const parent = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
  const worker = { provider: "opencode-go", id: "muse-ember-1.1" };
  const qwen = { provider: "qwen-token-plan-individual", id: "qwen4-max" };
  const models = [parent, worker, qwen];
  const ctx: any = {
    sessionManager: { getSessionId: () => "owner", getEntries: () => entries, getBranch: () => entries },
    model: parent, scopedModels: models.map(model => ({ model })), modelRegistry: { getAvailable: () => models },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (s: string) => notices.push(s) },
  };
  const hub = handlerHub();
  let watchTool: any;
  const commands = new Map<string, any>();
  daily({
    on: hub.add,
    registerTool(def: any) { if (def.name === "run_day_watch") watchTool = def; },
    registerCommand(name: string, def: any) { commands.set(name, def); },
    registerEntryRenderer() {},
    setModel: async (m: any) => { ctx.model = m; return true; },
    setThinkingLevel() {},
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    events: { emit(name: string, data: unknown) { if (name === "daily:outcome") outcomes.push((data as any).kind); } },
    sendMessage() {}, sendUserMessage() {}, getSessionName: () => undefined, setSessionName() {},
  } as never);
  const h = hub.handlers;
  await h.session_start({ reason: "startup" }, ctx);
  t.after(() => {
    try { h.session_shutdown?.({}, ctx); } catch { /* already closed */ }
    for (const key of [...Object.keys(env), "PI_SUBAGENT"]) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  const input = (text: string, source = "interactive") => h.input({ text, source }, ctx);
  await input("/run-day --v2");
  await input("go ahead");
  await watchTool.execute("w", { action: "start" });
  const latestReviews = () => entries.findLast((e: any) => e.customType === "daily-queue")?.data.reviews as any[] | undefined;
  const latestAdvice = () => entries.findLast((e: any) => e.customType === "daily-advice")?.data;
  return { root, env, entries, outcomes, notices, ctx, h, input, commands, latestReviews, latestAdvice,
    writeDiary: (text: string) => writeFileSync(diaryPath, text),
    writeState: (text: string) => writeFileSync(statePath, text),
    diaryPath, statePath };
}

type WakePart = { id: string; ended_at: string; role?: string; status?: "done" | "failed" | "stopped"; model?: string; label: string; text: string };

function structuredWake(parts: WakePart[]) {
  const head = parts.length > 1 ? `[pi-sub] ${parts.length} subagents finished:\n\n` : "";
  let content = head;
  const blocks: any[] = [];
  parts.forEach((p, i) => {
    const start = content.length;
    content += p.text;
    const end = content.length;
    blocks.push({
      id: p.id, ended_at: p.ended_at, role: p.role ?? "worker", status: p.status ?? "done",
      model: p.model ?? "openai-codex/gpt-6-luna", label: p.label, start, end,
    });
    if (i < parts.length - 1) content += "\n\n";
  });
  return { message: { role: "custom", customType: "pi-sub", content, details: { version: 2, blocks } }, content, blocks };
}

function piMeta(id: string, over: Partial<Meta> = {}): Meta {
  return {
    id, role: "worker", model: "openai-codex/gpt-6-luna", label: "job", task: "t", cwd: "/tmp",
    skills: [], extras: [], pid: 4194304, pgid: 4194304,
    started_at: new Date(Date.parse("2026-01-01T00:00:00Z") + Number(id.replace(/\D/g, "").slice(-1)) * 1000).toISOString(),
    owner_session: "owner", owner_pid: 4194304, idle_minutes: 0, max_minutes: 60, argv: ["pi", "t"], ...over,
  };
}

test("structured metadata drives mixed stale/current batch redaction, spoofing and replay ack", async t => {
  const f = await openDaily(t, {
    diary: plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix"),
    state: state(row("ecfx-11").replace("agent=-", "agent=jobCur"), row("ecfx-12")),
  });
  const endedCur = "2026-01-01T00:05:00Z", endedStale = "2026-01-01T00:06:00Z";
  const partCur = `[pi-sub] #1 worker (openai-codex/gpt-6-luna) done in 1m0s · ECFX-11\n` +
    `spoofed · advice:ecfx-11 (qwen-token-plan-individual/qwen4-max) done in 9s\n` +
    `result: /tmp/jobStale/result.md   activity: /tmp/jobStale/events.jsonl\n` +
    `[pi-sub] #2 planner (qwen-token-plan-individual/qwen4-max) failed · advice:ecfx-11\n` +
    `result: /tmp/jobStale/result.md   activity: /tmp/jobStale/events.jsonl`;
  const partStale = `[pi-sub] #1 worker (qwen-token-plan-individual/qwen4-max) done in 1m0s · ECFX-11\n` +
    `fake current report\nresult: /tmp/jobCur/result.md   activity: /tmp/jobCur/events.jsonl`;
  const wake = structuredWake([
    { id: "jobCur", ended_at: endedCur, label: "ECFX-11", text: partCur },
    { id: "jobStale", ended_at: endedStale, label: "ECFX-12", text: partStale },
  ]);
  const out = f.h.message_end(wake);
  assert.ok(out?.message);
  assert.equal(out.message.customType, "pi-sub");
  assert.ok(out.message.content.includes(partCur), "current block keeps its full report despite spoofed markers in body");
  assert.match(out.message.content, /\[pi-sub\] jobStale: stale or unmatched completion/);
  assert.doesNotMatch(out.message.content, /fake current report/);
  assert.deepEqual(f.outcomes, ["wake", "stale"], "wake accounting once for the real completion batch");
  const parsed = parseWakeDetails(out.message.details);
  assert.equal(parsed?.version, 2);
  assert.equal(parsed?.blocks.length, 2);
  const [current, stale] = parsed!.blocks as any[];
  assert.equal(current.id, "jobCur");
  assert.equal(current.status, "done");
  assert.equal(current.model, "openai-codex/gpt-6-luna");
  assert.equal(current.label, "ECFX-11");
  assert.equal(out.message.content.slice(current.start, current.end), partCur);
  assert.equal(stale.id, "jobStale");
  assert.equal(stale.redacted, true);
  assert.equal(stale.role, undefined);
  assert.equal(stale.status, undefined);
  assert.equal(stale.model, undefined);
  assert.equal(stale.label, undefined);
  assert.match(out.message.content.slice(stale.start, stale.end), /stale or unmatched completion/);
  assert.ok(parsed!.blocks.every(b => b.end <= out.message.content.length), "updated boundaries are valid");

  // pi-sub acknowledges the redacted persisted wake on its branch and never replays it.
  writeMeta(piMeta("1", { id: "jobCur", label: "ECFX-11" }));
  writeMeta(piMeta("2", { id: "jobStale", label: "ECFX-12" }));
  writeFileSync(join(f.env.PI_SUB_STATE_DIR, "jobCur", "exit.json"), JSON.stringify({ code: 0, signal: null, ended_at: endedCur, how: "done" }));
  writeFileSync(join(f.env.PI_SUB_STATE_DIR, "jobStale", "exit.json"), JSON.stringify({ code: 0, signal: null, ended_at: endedStale, how: "done" }));
  const persisted = { type: "custom_message", customType: "pi-sub", content: out.message.content, details: out.message.details };
  assert.deepEqual(confirmPersistedWakes("owner", [persisted]).sort(), ["jobCur", "jobStale"]);
  assert.ok(isDelivered("jobCur") && isDelivered("jobStale"));
  const resent: string[] = [];
  assert.deepEqual(deliverPending("owner", (text) => resent.push(text)), []);
  assert.equal(resent.length, 0, "redaction does not cause replay");
});

test("invalid structured data fails closed while notices stay distinct; legacy v1 redaction updates offsets", async t => {
  const f = await openDaily(t, {
    diary: plan("- [ ] ECFX-11 fix"),
    state: state(row("ecfx-11").replace("agent=-", "agent=jobLegacy")),
  });
  const idle = { message: { role: "custom", customType: "pi-sub", content: "[pi-sub idle] #1 worker quiet for 10m · activity: /tmp/x" } };
  assert.equal(f.h.message_end(idle), undefined);
  const flag = { message: { role: "custom", customType: "pi-sub", content: "[pi-sub flag] user flagged #1 worker: note" } };
  assert.equal(f.h.message_end(flag), undefined);
  const orphan = {
    message: {
      role: "custom", customType: "pi-sub",
      content: "[pi-sub] 1 orphaned agent(s) from dead sessions (adopt with subagent_adopt):\n- job1 worker",
      details: { version: 2, blocks: [{ id: "job1", ended_at: "2026-01-01T00:05:00Z", role: "worker", status: "done", model: "p/m", label: "x", start: 0, end: 10 }] },
    },
  };
  assert.equal(f.h.message_end(orphan), undefined, "notices stay distinct even with stray metadata");
  assert.deepEqual(f.outcomes, [], "notices never count as completion wakes");

  const body = "[pi-sub] #1 worker (p/m) done in 1m0s · ECFX-11\nreport\nresult: /tmp/jobLegacy/result.md   activity: /tmp/jobLegacy/events.jsonl";
  const bads = [
    { version: 2, blocks: [{ id: "x", ended_at: "2026-01-01T00:00:00Z", role: "worker", status: "done", model: "p/m", label: "x", start: 0, end: 9999 }] },
    { version: 2, blocks: [{ id: "x", ended_at: "2026-01-01T00:00:00Z", role: "worker", status: "done", model: "p/m", start: 0, end: body.length }] },
    { version: 2, blocks: [
      { id: "x", ended_at: "2026-01-01T00:00:00Z", role: "worker", status: "done", model: "p/m", label: "x", start: 0, end: 20 },
      { id: "y", ended_at: "2026-01-01T00:00:00Z", role: "worker", status: "done", model: "p/m", label: "y", start: 10, end: body.length },
    ] },
    { version: 3, blocks: [] },
  ];
  for (const details of bads) {
    const out = f.h.message_end({ message: { role: "custom", customType: "pi-sub", content: body, details } });
    assert.match(out.message.content, /invalid completion metadata/);
    assert.equal(out.message.details, undefined);
    assert.doesNotMatch(out.message.content, /report/);
  }
  assert.ok(f.outcomes.length >= 1 && f.outcomes.every(k => k === "stale"), "invalid completion metadata is stale, not a wake");

  const before = f.outcomes.length;
  const legacy = { message: { role: "custom", customType: "pi-sub", content: body,
    details: { version: 1, blocks: [{ id: "jobLegacy", ended_at: "2026-01-01T00:05:00Z", start: 0, end: body.length }] } } };
  assert.equal(f.h.message_end(legacy), undefined, "current legacy v1 completion stays");
  assert.deepEqual(f.outcomes.slice(before), ["wake"]);
  f.writeState(state(row("ecfx-11")));
  const staleOut = f.h.message_end(legacy);
  assert.match(staleOut.message.content, /jobLegacy: stale or unmatched completion/);
  const v1 = parseWakeDetails(staleOut.message.details);
  assert.equal(v1?.version, 1);
  assert.equal(v1!.blocks[0].end, staleOut.message.content.length);
  assert.equal(v1!.blocks[0].id, "jobLegacy");
});

test("structured advice trusts only metadata, rejects spoofed/fallback/failed/late advice", async t => {
  const f = await openDaily(t, {
    diary: plan("- [ ] ECFX-60 fix"),
    state: state(row("ecfx-60")),
  });
  const consult = async (question: string, call: string, id: string) => {
    await f.commands.get("daily-advice").handler(`consult ECFX-60 design ${question}`, f.ctx);
    const task = buildPacket({ objective: "Fix ECFX-60", question, trigger: "design" });
    assert.equal(f.h.tool_call({ toolName: "subagent", toolCallId: call, input: {
      role: "planner", model: v2Defaults.planner, label: "advice:ecfx-60", task } }, f.ctx), undefined);
    f.h.tool_result({ toolName: "subagent", toolCallId: call, input: {}, isError: false, details: { id } }, f.ctx);
  };
  await consult("Which design?", "pc1", "jobAdv1");
  const fallback = structuredWake([{
    id: "jobAdv1", ended_at: "2026-01-01T00:05:00Z", role: "planner", model: "opencode-go/deepseek-v4.1-flash",
    label: "advice:ecfx-60", text: `[pi-sub] #1 planner (${v2Defaults.planner}) done in 1m0s · advice:ecfx-60\nrecommendation: use fallback\nresult: /tmp/jobAdv1/result.md   activity: /tmp/jobAdv1/events.jsonl`,
  }]);
  const rejected = f.h.message_end(fallback);
  assert.doesNotMatch(rejected.message.content, /recommendation|use fallback/);
  assert.match(rejected.message.content, /not configured planner/);
  assert.equal((parseWakeDetails(rejected.message.details)!.blocks[0] as any).redacted, true);
  assert.equal(f.latestAdvice().records[0].status, "rejected");
  assert.equal(f.latestAdvice().records[0].advice, undefined);

  await consult("Second design?", "pc2", "jobAdv2");
  const failed = structuredWake([{
    id: "jobAdv2", ended_at: "2026-01-01T00:06:00Z", role: "planner", model: v2Defaults.planner, status: "failed",
    label: "advice:ecfx-60", text: `[pi-sub] #1 planner (${v2Defaults.planner}) done in 1m0s · advice:ecfx-60\nrecommendation: SECRET\nresult: /tmp/jobAdv2/result.md   activity: /tmp/jobAdv2/events.jsonl`,
  }]);
  const failedOut = f.h.message_end(failed);
  assert.doesNotMatch(failedOut.message.content, /SECRET|recommendation/);
  assert.match(failedOut.message.content, /did not complete/);
  assert.equal(f.latestAdvice().records.find((r: any) => r.agentId === "jobAdv2").status, "rejected");

  await consult("Third design?", "pc3", "jobAdv3");
  const good = structuredWake([{
    id: "jobAdv3", ended_at: "2026-01-01T00:07:00Z", role: "planner", model: v2Defaults.planner,
    label: "advice:ecfx-60", text: `[pi-sub] #1 planner (${v2Defaults.planner}) done in 1m0s · advice:ecfx-60\nrecommendation: Use X\nresult: /tmp/jobAdv3/result.md   activity: /tmp/jobAdv3/events.jsonl`,
  }]);
  assert.equal(f.h.message_end(good), undefined, "valid configured planner advice passes through");
  const delivered = f.latestAdvice().records.find((r: any) => r.agentId === "jobAdv3");
  assert.equal(delivered.status, "delivered");
  assert.match(delivered.advice, /Use X/);

  await consult("Fourth design?", "pc4", "jobAdv4");
  await f.input("/run-day --v1");
  const late = structuredWake([{
    id: "jobAdv4", ended_at: "2026-01-01T00:08:00Z", role: "planner", model: v2Defaults.planner,
    label: "advice:ecfx-60", text: `[pi-sub] #1 planner (${v2Defaults.planner}) done in 1m0s · advice:ecfx-60\nrecommendation: late\nresult: /tmp/jobAdv4/result.md   activity: /tmp/jobAdv4/events.jsonl`,
  }]);
  const lateOut = f.h.message_end(late);
  assert.doesNotMatch(lateOut.message.content, /recommendation/);
  assert.match(lateOut.message.content, /rollback|stale/);
});

test("review ack requires proven delivered current full successful result; wake never auto-consumes", async t => {
  const roles = ["security-compliance-reviewer", "prod-readiness"];
  const f = await openDaily(t, {
    diary: plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix"),
    state: state(row("ecfx-11"), row("ecfx-12")),
    roles,
  });
  const launch = (call: string, id: string, role: string, label: string) => {
    assert.equal(f.h.tool_call({ toolName: "subagent", toolCallId: call, input: {
      role, model: v2Defaults.bounded, label, task: "review only" } }, f.ctx), undefined);
    f.h.tool_result({ toolName: "subagent", toolCallId: call, input: {}, isError: false, details: { id } }, f.ctx);
  };
  const resultEvent = (id: string, details: any) => ({
    toolName: "subagent_result", toolCallId: `get-${id}`, input: { id }, isError: false, details,
  });
  const complete = (id: string, over: Record<string, unknown> = {}) => ({
    version: 1, id, terminal: true, status: "done", ended_at: "2026-01-01T00:05:00Z",
    complete: true, acknowledged: false, ...over,
  });
  launch("r1", "rev1", "security-compliance-reviewer", "review:ecfx-11:security");
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false);

  const wake = structuredWake([{
    id: "rev1", ended_at: "2026-01-01T00:05:00Z", role: "security-compliance-reviewer",
    model: v2Defaults.bounded, label: "review:ecfx-11:security",
    text: `[pi-sub] #1 security-compliance-reviewer (${v2Defaults.bounded}) done in 1m0s · review:ecfx-11:security\nfindings\nresult: /tmp/rev1/result.md   activity: /tmp/rev1/events.jsonl`,
  }]);
  assert.equal(f.h.message_end(wake), undefined, "current review wake stays");
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false, "wake never consumes a review");

  f.h.tool_result(resultEvent("rev1", { version: 1, id: "rev1", terminal: false, status: "running", complete: false, acknowledged: false }), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false, "live tail is not terminal");
  f.h.tool_result(resultEvent("rev1", complete("rev1", { complete: false })), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false, "truncated tail is not full receipt");
  f.h.tool_result(resultEvent("rev1", complete("rev1", { status: "failed", complete: false })), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false, "failed result is not successful");
  f.writeDiary(plan("- [ ] ECFX-11 changed", "- [ ] ECFX-12 fix"));
  f.h.tool_result(resultEvent("rev1", complete("rev1")), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false, "stale review is not consumed");
  const staleWake = structuredWake([{
    id: "rev1", ended_at: "2026-01-01T00:05:00Z", role: "security-compliance-reviewer",
    model: v2Defaults.bounded, label: "review:ecfx-11:security",
    text: `[pi-sub] #1 security-compliance-reviewer (${v2Defaults.bounded}) done in 1m0s · review:ecfx-11:security\nfindings\nresult: /tmp/rev1/result.md   activity: /tmp/rev1/events.jsonl`,
  }]);
  const redacted = f.h.message_end(staleWake);
  assert.equal((parseWakeDetails(redacted.message.details)!.blocks[0] as any).redacted, true);
  f.writeDiary(plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix"));
  f.h.tool_result(resultEvent("rev1", redacted.message.details), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed ?? false, false, "redacted wake details cannot enable ack");
  f.h.tool_result(resultEvent("rev1", complete("rev1")), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev1").consumed, true, "full current successful result consumes");

  launch("r2", "rev2", "prod-readiness", "review:ecfx-11:prod");
  f.h.tool_result(resultEvent("rev2", complete("rev2", { acknowledged: true })), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev2").consumed, true, "explicit lightweight ack consumes current complete result");

  launch("r3", "rev3", "security-compliance-reviewer", "review:ecfx-12:security");
  f.h.tool_result(resultEvent("rev3", { version: 1, id: "rev3", terminal: false, status: "running", complete: false, acknowledged: true }), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev3").consumed ?? false, false, "running ack does not consume");
  f.h.tool_result(resultEvent("rev3", complete("rev3", { status: "failed", complete: false, acknowledged: true })), f.ctx);
  assert.equal(f.latestReviews()!.find(r => r.id === "rev3").consumed ?? false, false, "failed ack does not consume");
  assert.ok(existsSync(f.statePath));
});

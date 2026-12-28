import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import daily from "./index.ts";
import { reconcileQueue } from "./queue.ts";
import { reserveReview, reviewCurrent, validReviews, REVIEW_CAP } from "./reviews.ts";
import { v2Defaults } from "./models.ts";
import { writeMeta } from "../pi-sub/state.ts";

const today = "2026-01-01";
const diary = "<!-- start-day:start -->\n- [ ] ECFX-11 fix\n- [ ] ECFX-12 fix\n<!-- start-day:end -->";
const row = (key: string) => `- ${key} | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=simple`;
const state = `# run-day ${today}\nmax_agents: 1\npriority: -\n${row("ecfx-11")}\n${row("ecfx-12")}`;
const specialist = "security-compliance-reviewer";
const input = { role: specialist, model: v2Defaults.bounded, label: "review:ecfx-11:security", task: "Read the existing specialist instructions and review only." };
const base = { today, diary, state, provisional: "", approved: true, pool: [v2Defaults.bounded] };

test("review admission preserves exact roles and tools, capacity, ownership, pause, priority and revisions", t => {
  const root = mkdtempSync(join(tmpdir(), "review-roles-"));
  const old = process.env.PI_SUB_AGENTS_DIR;
  process.env.PI_SUB_AGENTS_DIR = root;
  t.after(() => { if (old === undefined) delete process.env.PI_SUB_AGENTS_DIR; else process.env.PI_SUB_AGENTS_DIR = old; rmSync(root, { recursive: true, force: true }); });
  const file = join(root, specialist + ".md");
  const body = "---\ntools: read, grep, find, ls\n---\nExact security instructions";
  writeFileSync(file, body);
  writeFileSync(join(root, "regression-reviewer.md"), "---\ntools: read, grep, find, ls\n---\nCheck before/after behavior");
  const q = reconcileQueue({ ...base, running: [{ id: "work", label: "ECFX-11" }] });
  assert.equal(q.free, 0);
  const r = reserveReview(q, [], "a", input, base.pool);
  assert.equal(r.role, specialist);
  assert.equal(readFileSync(file, "utf8"), body);
  assert.ok(validReviews([r]));
  assert.ok(reviewCurrent(q, r));
  assert.equal(REVIEW_CAP, 7);
  const regression = reserveReview(q, [], "reg", { ...input, role: "regression-reviewer", label: "review:ecfx-11:regression-reviewer" }, base.pool);
  assert.equal(regression.role, "regression-reviewer");
  assert.ok(validReviews([regression]));
  assert.throws(() => reserveReview(q, [r], "b", input, base.pool), /Duplicate/);
  assert.throws(() => reserveReview(q, [r], "a", { ...input, label: "review:ecfx-11:other" }, base.pool), /Duplicate/);
  const multi = reserveReview(q, [], "multi", { ...input, label: "review:ecfx-11+ecfx-12:security" }, base.pool);
  assert.equal(multi.targets.length, 2);
  assert.throws(() => reserveReview(q, [], "dup-target", { ...input, label: "review:ecfx-11+ecfx-11:security" }, base.pool), /Duplicate/);
  const aliasQ = reconcileQueue({ ...base, diary: diary.replace("ECFX-11 fix", "ECFX-11 fix <!-- p1 -->") });
  assert.throws(() => reserveReview(aliasQ, [], "dup-canonical", { ...input, label: "review:ecfx-11+p1:security" }, base.pool), /Duplicate/);
  assert.ok(!reviewCurrent(reconcileQueue({ ...base, diary: diary.replace("ECFX-12 fix", "ECFX-12 changed") }), multi));
  const six = Array.from({ length: 6 }, (_, i) => ({ ...r, call: `c${i}`, label: `review:ecfx-11:l${i}` }));
  const seventh = reserveReview(q, six, "c6", { ...input, label: "review:ecfx-11:l6" }, base.pool);
  assert.equal(seventh.call, "c6");
  const seven = [...six, seventh];
  assert.ok(validReviews(seven));
  assert.throws(() => reserveReview(q, seven, "c7", { ...input, label: "review:ecfx-11:l7" }, base.pool), /full/);
  for (const role of ["worker", "planner", "researcher", "unknown"]) assert.throws(() => reserveReview(q, [], "a", { ...input, role }, base.pool));
  assert.throws(() => reserveReview(q, [], "unknown-lens", { ...input, role: "unknown-lens", label: "review:ecfx-11:unknown-lens" }, base.pool), /existing review-local specialist role/);
  assert.ok(!validReviews([{ ...r, role: "unknown-lens" }]));
  rmSync(file);
  assert.throws(() => reserveReview(q, [], "a", input, base.pool), /unknown role/);
  writeFileSync(file, body);
  assert.throws(() => reserveReview(q, [], "a", input, []), /live selected/);
  assert.throws(() => reserveReview(q, [], "a", { ...input, with: ["web"] }, base.pool), /tools/);
  writeFileSync(file, body.replace("tools: read", "tools: write, read"));
  assert.throws(() => reserveReview(q, [], "a", input, base.pool), /read-only/);
  writeFileSync(file, body);
  for (const changed of [state.replace("owner=main", "owner=external:ECFX-11"), state.replace("priority: -", "priority: ecfx-12"),
    state.replace("priority: -", "priority: -\npause: all"), state.replace("priority: -", "priority: -\npause: ecfx-11"),
    state.replace("needs_you=no", "needs_you=yes"), state.replace("max_agents: 1", "max_agents: ?")]) {
    const denied = reconcileQueue({ ...base, state: changed });
    assert.throws(() => reserveReview(denied, [], "a", input, base.pool));
    assert.ok(!reviewCurrent(denied, r));
  }
  assert.ok(!reviewCurrent(reconcileQueue({ ...base, diary: diary.replace("fix", "changed") }), r));
  assert.ok(reviewCurrent(reconcileQueue({ ...base, notes: "## ecfx-11\n- 10:00 done: checked" }), r), "done evidence does not block a review");
  assert.ok(reviewCurrent(reconcileQueue({ ...base, diary: diary.replace("- [ ] ECFX-11 fix", "- [!] ECFX-11 fix") }), r), "blocked marker does not block a review");
  assert.ok(reviewCurrent(reconcileQueue({ ...base, state: state.replace(row("ecfx-11"), row("ecfx-11") + " | waiting=merge") }), r), "waiting does not block a review");
  assert.ok(reserveReview(reconcileQueue({ ...base, notes: "## ecfx-11\n- 10:00 done: checked" }), [], "evidence-ok", input, base.pool));
  assert.ok(!reviewCurrent(q, { ...r, consumed: true }));
  assert.ok(!validReviews([r, r]));
  assert.ok(!validReviews([r, { ...r, call: "other" }]));
  assert.ok(!validReviews([{ ...r, targets: [...r.targets, ...r.targets] }]));
});

test("named review lifecycle: saturated work, parallel panel, result, reload, stale, later guard and denial metrics", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-review-"));
  const old = { ...process.env };
  const env = { HOME: root, DOTFILES_DIR: root, WIKI_DIR: root, PATH: root, DECISIONS_DIR: root,
    RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: root, PI_SUB_STATE_DIR: root, PI_SUB_AGENTS_DIR: join(root, "roles") };
  Object.assign(process.env, env); delete process.env.PI_SUBAGENT;
  mkdirSync(join(root, "diary")); mkdirSync(env.PI_SUB_AGENTS_DIR);
  writeFileSync(join(root, "diary", today + ".md"), diary); writeFileSync(join(root, today + ".md"), state);
  for (const role of [specialist, "prod-readiness", "invent-simplify-reviewer", "regression-reviewer", "vue-expert", "typescript-expert", "reviewer"])
    writeFileSync(join(env.PI_SUB_AGENTS_DIR, role + ".md"), `---\ntools: read, grep, find, ls\n---\n${role} own instructions`);
  const entries: any[] = [], outcomes: string[] = [], notices: string[] = [];
  const parent = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
  const ctx: any = { sessionManager: { getSessionId: () => "owner", getEntries: () => entries, getBranch: () => entries },
    model: parent, scopedModels: [{ model: parent }], modelRegistry: { getAvailable: () => [parent] },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (s: string) => notices.push(s) } };
  const open = async () => {
    const handlers = new Map<string, Function[]>(); const commands = new Map<string, any>(); let watch: any;
    const fire = (name: string, event: any = {}) => {
      let answer: any;
      for (const fn of handlers.get(name) ?? []) { const r = fn(event, ctx); if (r !== undefined) answer = r; if (r?.block) break; }
      return answer;
    };
    daily({ on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
      registerTool(def: any) { watch = def; }, registerCommand(name: string, def: any) { commands.set(name, def); },
      registerEntryRenderer() {}, setModel: () => true, setThinkingLevel() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
      events: { emit(name: string, data: any) { if (name === "daily:outcome") outcomes.push(data.kind); } } } as never);
    await fire("session_start", { reason: "startup" });
    return { fire, commands, input: (text: string) => fire("input", { text, source: "interactive" }),
      watch: () => watch.execute("w", { action: "start" }),
      call: (call: string, args = input) => fire("tool_call", { toolName: "subagent", toolCallId: call, input: args }),
      result: (call: string, id: string, isError = false) => fire("tool_result", { toolName: "subagent", toolCallId: call, input: {}, details: { id }, isError }),
      lookup: (id: string) => fire("tool_call", { toolName: "subagent_result", toolCallId: `get-${id}`, input: { id } }) };
  };
  let a = await open();
  t.after(() => { a.fire("session_shutdown"); for (const key of [...Object.keys(env), "PI_SUBAGENT"]) {
    if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
  } rmSync(root, { recursive: true, force: true }); });
  await a.input("/run-day --v2");
  assert.ok(a.call("before-go").block);
  await a.input("go ahead");
  assert.ok(a.call("before-watch").block);
  await a.watch();
  assert.equal(a.call("work", { ...input, role: "worker", label: "ECFX-11" }), undefined);
  for (const [i, role] of [specialist, "prod-readiness", "invent-simplify-reviewer", "regression-reviewer", "vue-expert", "typescript-expert", "reviewer"].entries()) {
    assert.equal(a.call(`r${i}`, { ...input, role, label: `review:ecfx-11:l${i}` }), undefined);
    a.result(`r${i}`, `review${i}`); a.result(`r${i}`, `review${i}`);
  }
  assert.equal(outcomes.filter(k => k === "dispatch").length, 7);
  const sections: any = {};
  a.fire("before_agent_start", { systemPromptOptions: { sections } });
  assert.match(sections.daily_queue, /v2 queue: 0 free; 1 reserved/);
  assert.match(sections.daily_queue, /Review lane: 7\/7 reserved \(independent of work slots\)/);
  assert.ok(a.call("overflow").block);
  assert.ok(a.call("planner", { ...input, role: "planner" }).block);
  // A generic worker substitute, unknown role, or missing role is denied and each blocked call
  // counts one rejection; repeating the same call id does not double count.
  const deniedBefore = outcomes.filter(k => k === "rejected").length;
  assert.ok(a.call("deny-worker", { ...input, role: "worker", label: "review:ecfx-11:worker" }).block);
  assert.ok(a.call("deny-worker", { ...input, role: "worker", label: "review:ecfx-11:worker" }).block);
  assert.equal(outcomes.filter(k => k === "rejected").length, deniedBefore + 1);
  assert.ok(a.call("deny-unknown", { ...input, role: "not-an-agent" }).block);
  assert.equal(outcomes.filter(k => k === "rejected").length, deniedBefore + 2);
  const runningDenied = outcomes.filter(k => k === "rejected").length;
  await a.commands.get("daily-review").handler("release review1", ctx);
  assert.match(notices.at(-1)!, /exists or is uncertain/);
  assert.equal(outcomes.filter(k => k === "rejected").length, runningDenied, "lying release does not fake a rejection");
  // A real running review record must not occupy a work slot, even after reload.
  writeMeta({ id: "review0", role: specialist, model: input.model, label: "review:ecfx-11:l0", owner_session: "owner" } as never);
  a.result("work", "", true);
  assert.equal(a.call("work-again", { ...input, role: "worker", label: "ECFX-11" }), undefined);
  a.result("work-again", "", true);
  a.fire("session_shutdown"); a = await open();
  assert.ok(a.call("reload-full").block);
  assert.equal(a.lookup("review0"), undefined);
  assert.equal(a.call("work-after-reload", { ...input, role: "worker", label: "ECFX-11" }), undefined,
    "unread review reservations do not occupy the work slot after reload");
  a.result("work-after-reload", "", true);
  mkdirSync(join(root, "review0"), { recursive: true });
  const ended = new Date().toISOString();
  writeFileSync(join(root, "review0", "exit.json"), JSON.stringify({ code: 0, signal: null, how: "done", ended_at: ended }));
  writeFileSync(join(root, "review0", "result.md"), "B: one finding\n");
  a.fire("tool_result", { toolName: "subagent_result", input: { id: "review0" }, isError: false,
    details: { version: 1, id: "review0", terminal: true, status: "done", ended_at: ended, complete: true, acknowledged: false } });
  assert.ok(a.lookup("review0").block, "already consumed result cannot apply twice");
  assert.equal(a.call("replacement"), undefined);
  const beforeLaterGuard = outcomes.filter(k => k === "rejected").length;
  a.fire("tool_execution_end", { toolName: "subagent", toolCallId: "replacement", isError: true });
  assert.equal(outcomes.filter(k => k === "rejected").length, beforeLaterGuard + 1, "later guard counts one rejection");
  assert.equal(a.call("replacement2"), undefined, "later guard releases known-unlaunched review");
  a.result("replacement2", "", true);
  assert.equal(readFileSync(join(root, today + ".md"), "utf8"), state, "reviewer ids never enter the run state");
  const changed = diary.replace("fix", "edited"); writeFileSync(join(root, "diary", today + ".md"), changed);
  assert.ok(a.lookup("review1").block, "changed target result is stale");
  assert.ok(a.call("changed").block, "unread changed plan cannot launch");
  const n = outcomes.filter(k => k === "rejected").length;
  a.call("changed");
  assert.equal(outcomes.filter(k => k === "rejected").length, n, "one rejection per call ID");
  writeFileSync(join(root, today + ".owner"), "other\n");
  assert.ok(a.call("lost-owner").block);
});

test("uncertain review launch reconciles by label after reload and releases finished or unlaunched", async t => {
  const root = mkdtempSync(join(tmpdir(), "daily-review-reconcile-"));
  const old = { ...process.env };
  const env = { HOME: root, DOTFILES_DIR: root, WIKI_DIR: root, PATH: root, DECISIONS_DIR: root,
    RUN_DAY_DATE: today, RUN_DAY_STATE_DIR: root, PI_SUB_STATE_DIR: root, PI_SUB_AGENTS_DIR: join(root, "roles") };
  Object.assign(process.env, env); delete process.env.PI_SUBAGENT;
  mkdirSync(join(root, "diary")); mkdirSync(env.PI_SUB_AGENTS_DIR);
  writeFileSync(join(root, "diary", today + ".md"), diary); writeFileSync(join(root, today + ".md"), state);
  for (const role of [specialist, "prod-readiness", "reviewer"])
    writeFileSync(join(env.PI_SUB_AGENTS_DIR, role + ".md"), `---\ntools: read, grep, find, ls\n---\n${role} own instructions`);
  const entries: any[] = [], notices: string[] = [];
  const parent = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
  const ctx: any = { sessionManager: { getSessionId: () => "owner", getEntries: () => entries, getBranch: () => entries },
    model: parent, scopedModels: [{ model: parent }], modelRegistry: { getAvailable: () => [parent] },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (s: string) => notices.push(s) } };
  const open = async () => {
    const handlers = new Map<string, Function[]>(); const commands = new Map<string, any>(); let watch: any;
    const fire = (name: string, event: any = {}) => {
      let answer: any;
      for (const fn of handlers.get(name) ?? []) { const r = fn(event, ctx); if (r !== undefined) answer = r; if (r?.block) break; }
      return answer;
    };
    daily({ on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
      registerTool(def: any) { watch = def; }, registerCommand(name: string, def: any) { commands.set(name, def); },
      registerEntryRenderer() {}, setModel: () => true, setThinkingLevel() {},
      appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
      events: { emit() {} } } as never);
    await fire("session_start", { reason: "startup" });
    return { fire, commands, input: (text: string) => fire("input", { text, source: "interactive" }),
      watch: () => watch.execute("w", { action: "start" }),
      call: (call: string, data: any) => fire("tool_call", { toolName: "subagent", toolCallId: call, input: data }) };
  };
  const latestReviews = () => entries.findLast(e => e.customType === "daily-queue").data.reviews as any[];
  const exit = (id: string) => {
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, "exit.json"), JSON.stringify({ code: 0, signal: null, how: "done", ended_at: new Date().toISOString() }));
  };
  let a = await open();
  t.after(() => { a.fire("session_shutdown"); for (const key of [...Object.keys(env), "PI_SUBAGENT"]) {
    if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
  } rmSync(root, { recursive: true, force: true }); });
  await a.input("/run-day --v2");
  await a.input("go ahead");
  await a.watch();
  const launch = (call: string, role: string, label: string) =>
    a.call(call, { ...input, role, label, task: "Review only." });
  assert.equal(launch("uncertain", specialist, "review:ecfx-11:security"), undefined);
  assert.equal(launch("oldonly", specialist, "review:ecfx-12:security"), undefined);
  writeMeta({ id: "20251231-120000-old1", role: specialist, model: input.model, label: "review:ecfx-12:security",
    owner_session: "owner", started_at: "2025-12-31T12:00:00Z" } as never);
  exit("20251231-120000-old1");
  writeMeta({ id: "revrun", role: specialist, model: input.model, label: "review:ecfx-11:security",
    owner_session: "owner", started_at: new Date().toISOString() } as never);
  a.fire("session_shutdown"); a = await open();
  assert.equal(latestReviews().find(r => r.call === "oldonly").id, undefined,
    "an older same-label agent from a prior day never binds to a new review reservation");
  await a.commands.get("daily-review").handler("release uncertain", ctx);
  assert.match(notices.at(-1)!, /exists or is uncertain/);
  assert.equal(latestReviews()[0].id, "revrun", "reload reconciles the uncertain label to the pi-sub agent id");
  exit("revrun");
  await a.commands.get("daily-review").handler("release revrun", ctx);
  assert.match(notices.at(-1)!, /released/);
  assert.equal(latestReviews()[0].consumed, true, "release by agent-id finds the label-bound review");

  assert.equal(launch("uncertain2", "prod-readiness", "review:ecfx-11:prod"), undefined);
  writeMeta({ id: "revdone", role: "prod-readiness", model: input.model, label: "review:ecfx-11:prod",
    owner_session: "owner", started_at: new Date().toISOString() } as never);
  exit("revdone");
  a.fire("session_shutdown"); a = await open();
  await a.commands.get("daily-review").handler("release uncertain2", ctx);
  assert.match(notices.at(-1)!, /released/);
  assert.equal(latestReviews().find(r => r.call === "uncertain2").consumed, true, "finished existing-label job releases by call after reload");

  assert.equal(launch("unlaunched", "reviewer", "review:ecfx-11:reviewer"), undefined);
  await a.commands.get("daily-review").handler("release unlaunched", ctx);
  assert.match(notices.at(-1)!, /released/);
  assert.equal(latestReviews().find(r => r.call === "unlaunched").consumed, true, "verified unlaunched call releases");
});

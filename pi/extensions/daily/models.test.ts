import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, loadDailyModels, v2Defaults, workerInstructions } from "./models.ts";
import daily from "./index.ts";

test("daily config defaults, overrides and errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "daily-models-"));
  const path = join(dir, "models.json");
  try {
    assert.deepEqual(loadDailyModels(path), defaults);
    assert.deepEqual(loadDailyModels(path, v2Defaults), v2Defaults, "missing file uses the per-mode fallback");
    assert.equal(defaults.complex, defaults.worker);
    assert.equal(defaults.planner, "qwen-token-plan-individual/qwen4-max");
    writeFileSync(path, JSON.stringify({ worker: "p/new", routineThinking: "medium" }));
    const partial = loadDailyModels(path);
    assert.equal(partial.worker, "p/new");
    assert.equal(partial.complex, "p/new", "omitted complex follows the resolved worker");
    assert.equal(partial.planner, defaults.planner, "omitted planner uses the default planner");
    assert.equal(partial.routineThinking, "medium");
    writeFileSync(path, JSON.stringify({ worker: "p/v2new" }));
    const partialV2 = loadDailyModels(path, v2Defaults);
    assert.equal(partialV2.worker, "p/v2new");
    assert.equal(partialV2.complex, "p/v2new", "omitted complex follows the resolved v2 worker");
    assert.equal(partialV2.orchestrator, v2Defaults.orchestrator, "omitted v2 fields use the v2 fallback, not v1 defaults");
    assert.equal(partialV2.bounded, v2Defaults.bounded);
    assert.equal(partialV2.planner, v2Defaults.planner);
    assert.equal(partialV2.routineThinking, v2Defaults.routineThinking);
    const customFallback = { ...v2Defaults, orchestrator: "p/fallback-orch", planner: "p/fallback-planner" };
    const partialCustom = loadDailyModels(path, customFallback);
    assert.equal(partialCustom.orchestrator, "p/fallback-orch");
    assert.equal(partialCustom.planner, "p/fallback-planner", "omitted planner uses the supplied fallback");
    const custom = {
      orchestrator: "p/orch", worker: "p/work", complex: "p/deep", bounded: "p/check", planner: "p/plan",
      workerThinking: "medium", complexThinking: "max", boundedThinking: "low", routineThinking: "off", importantThinking: "high",
    };
    writeFileSync(path, JSON.stringify(custom));
    assert.deepEqual(loadDailyModels(path), custom);
    writeFileSync(path, JSON.stringify({ ...custom, complex: "p/deep:max" }));
    assert.throws(() => loadDailyModels(path), /complex/);
    writeFileSync(path, JSON.stringify({ ...custom, planner: "p/plan:high" }));
    assert.throws(() => loadDailyModels(path), /planner/);
    writeFileSync(path, JSON.stringify({ ...custom, bogus: "p/nope" }));
    assert.throws(() => loadDailyModels(path), /unknown field bogus/);
    writeFileSync(path, '{"workerThinking":"bad"}');
    assert.throws(() => loadDailyModels(path), /workerThinking/);
    writeFileSync(path, '{"worker":"p/x:max"}');
    assert.throws(() => loadDailyModels(path), /worker/);
    writeFileSync(path, '{');
    assert.throws(() => loadDailyModels(path), /daily models/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run-day selects the configured session model and rejects unavailable models", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daily-start-"));
  const old = { ...process.env };
  Object.assign(process.env, { DOTFILES_DIR: dir, HOME: dir, PATH: dir, RUN_DAY_STATE_DIR: dir, WIKI_DIR: dir, DECISIONS_DIR: dir });
  delete process.env.PI_SUBAGENT;
  mkdirSync(join(dir, "pi"));
  writeFileSync(join(dir, "pi", "daily-models.json"), JSON.stringify({ orchestrator: "p/main", worker: "p/child", bounded: "p/child", importantThinking: "medium" }));
  const handlers: Record<string, Function[]> = {};
  const changes: string[] = [];
  let allowModel = true;
  const pi = { on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); }, registerTool() {}, registerCommand() {}, registerEntryRenderer() {}, appendEntry() {}, events: { emit() {} }, setModel: async (m: { id: string }) => { changes.push(m.id); return allowModel; }, setThinkingLevel: (s: string) => changes.push(s) };
  const main = { provider: "p", id: "main" };
  const child = { provider: "p", id: "child" };
  const ctx = { sessionManager: { getSessionId: () => "test" }, isIdle: () => true, hasPendingMessages: () => false, modelRegistry: { getAvailable: () => [main, child] }, scopedModels: [{ model: child }], model: main, ui: { notify() {} } };
  try {
    daily(pi as never);
    await handlers.session_start[0]({ reason: "startup" }, ctx);
    await handlers.input[0]({ text: "/run-day", source: "interactive" }, ctx);
    assert.deepEqual(changes, ["main"]);
    handlers.input[1]({ text: "/run-day", source: "interactive" }, ctx);
    assert.deepEqual(changes, ["main", "medium"]);
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    handlers.before_agent_start[0](event, ctx);
    assert.match(event.systemPromptOptions.sections.daily_models, /p\/child:high/);
    assert.match(event.systemPromptOptions.sections.daily_models, /complex work, approach and retry p\/child:max/);
    allowModel = false;
    assert.deepEqual(await handlers.input[0]({ text: "/run-day", source: "interactive" }, ctx), { action: "handled" });
    ctx.modelRegistry.getAvailable = () => [child];
    const result = await handlers.input[0]({ text: "/run-day", source: "interactive" }, ctx);
    assert.deepEqual(result, { action: "handled" });
    handlers.session_shutdown[0]();
  } finally {
    for (const key of ["DOTFILES_DIR", "HOME", "PATH", "RUN_DAY_STATE_DIR", "WIKI_DIR", "DECISIONS_DIR", "PI_SUBAGENT"]) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatch uses the live selected and available pool, with one-worker fallback", () => {
  const a = { provider: "openai-codex", id: "gpt-6.1-terra" };
  const b = { provider: "openai-codex", id: "gpt-6-luna" };
  const ctx = { scopedModels: [{ model: a }, { model: b }], model: a, modelRegistry: { getAvailable: () => [a, b] } };
  assert.match(workerInstructions(defaults, ctx), /gpt-6.1-terra:max/);
  ctx.modelRegistry.getAvailable = () => [b];
  assert.match(workerInstructions(defaults, ctx), /unavailable/);
  assert.match(workerInstructions(defaults, ctx), /implementation openai-codex\/gpt-6-luna:high/);
  ctx.scopedModels = [{ model: a }];
  assert.match(workerInstructions(defaults, ctx), /Dispatch nothing/);
});

test("dispatch roles map distinctly and fall back deterministically across configured models", () => {
  const config = { ...defaults, orchestrator: "p/orch", worker: "p/work", complex: "p/deep", bounded: "p/check" };
  const m = (full: string) => { const [provider, id] = full.split("/"); return { provider, id }; };
  const all = [config.worker, config.complex, config.bounded].map(m);
  const ctx = { scopedModels: all.map(model => ({ model })), model: all[0], modelRegistry: { getAvailable: () => all } };
  const text = workerInstructions(config, ctx);
  assert.match(text, /implementation p\/work:high/);
  assert.match(text, /complex work, approach and retry p\/deep:max/);
  assert.match(text, /bounded work, review rounds and children p\/check:high/);
  ctx.modelRegistry.getAvailable = () => [all[0], all[2]];
  const missingComplex = workerInstructions(config, ctx);
  assert.match(missingComplex, /unavailable/);
  assert.match(missingComplex, /complex work, approach and retry p\/work:max/, "complex falls back to worker");
  assert.match(missingComplex, /bounded work, review rounds and children p\/check:high/);
  ctx.modelRegistry.getAvailable = () => [all[2]];
  const onlyBounded = workerInstructions(config, ctx);
  assert.match(onlyBounded, /implementation p\/check:high/);
  assert.match(onlyBounded, /complex work, approach and retry p\/check:max/);
  ctx.modelRegistry.getAvailable = () => [];
  assert.match(workerInstructions(config, ctx), /Dispatch nothing/);
});

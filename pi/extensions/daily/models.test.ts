import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, loadDailyModels, workerInstructions } from "./models.ts";
import daily from "./index.ts";

test("daily config defaults, overrides and errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "daily-models-"));
  const path = join(dir, "models.json");
  try {
    assert.deepEqual(loadDailyModels(path), defaults);
    writeFileSync(path, JSON.stringify({ worker: "p/new", routineThinking: "medium" }));
    assert.equal(loadDailyModels(path).worker, "p/new");
    assert.equal(loadDailyModels(path).routineThinking, "medium");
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

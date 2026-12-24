import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import daily from "./index.ts";

// Exercise the installed Pi's actual prompt/extension pipeline, without a provider request.
const sdkPath = join(homedir(), ".pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
test("installed Pi expands typed and resumed daily prompts only after model configuration", { skip: !existsSync(sdkPath) }, async () => {
  const sdk = await import(sdkPath);
  const ai = await import(join(homedir(), ".pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-ai/dist/compat.js"));
  const root = mkdtempSync(join(tmpdir(), "daily-pi-integration-"));
  const old = { ...process.env };
  process.env.DOTFILES_DIR = root;
  process.env.RUN_DAY_STATE_DIR = join(root, "state");
  process.env.RUN_DAY_DATE = "2026-01-01";
  process.env.WIKI_DIR = join(root, "wiki");
  delete process.env.PI_SUBAGENT;
  Object.assign(process.env, { HOME: root, PATH: root, DECISIONS_DIR: root, PI_SUB_STATE_DIR: root });
  mkdirSync(join(root, "pi"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "2026-01-01.md"), "# day\n");
  const configPath = join(root, "pi", "daily-models.json");
  const config = { orchestrator: "openai/gpt-4o", worker: "openai/gpt-4o", bounded: "openai/gpt-4o", routineThinking: "low" };
  writeFileSync(configPath, JSON.stringify(config));
  let session: any;
  try {
    const settings = sdk.SettingsManager.inMemory({ retry: { enabled: false } });
    const runtime = await sdk.ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json") });
    await runtime.setRuntimeApiKey("openai", "test-key");
    const model = ai.getModel("openai", "gpt-4.1");
    const worker = ai.getModel("openai", "gpt-4o");
    assert.ok(model && worker);
    const captured: any[] = [];
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, extensionFactories: [daily, (pi: any) => pi.on("before_agent_start", (e: any, ctx: any) => { captured.push({ prompt: e.prompt, section: e.systemPromptOptions.sections.daily_models, model: ctx.model.id }); })], promptsOverride: () => ({ prompts: [{ name: "run-day", description: "test", filePath: join(root, "run-day.md"), sourceInfo: sdk.createSyntheticSourceInfo("test", { source: "sdk" }), content: "expanded $ARGUMENTS" }], diagnostics: [] }) });
    await loader.reload();
    ({ session } = await sdk.createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model, scopedModels: [{ model: worker }], resourceLoader: loader, settingsManager: settings, sessionManager: sdk.SessionManager.inMemory(root), noTools: "all" }));
    session.agent.streamFunction = () => { throw new Error("offline test"); };
    await session.bindExtensions({ commandContextActions: { reload: async () => session.reload() } });
    await session.prompt("/run-day --v2 --dry");
    assert.equal(captured.length, 0);
    assert.equal(existsSync(join(root, "state", "2026-01-01.owner")), false);
    await session.prompt("/run-day --v1 typed").catch(() => {});
    assert.equal(captured[0].prompt, "expanded typed");
    assert.match(captured[0].section, /openai\/gpt-4o/);
    assert.equal(captured[0].model, "gpt-4o");
    await session.reload();
    await session.prompt("after reload").catch(() => {});
    assert.match(captured[1].section, /openai\/gpt-4o/);
    await session.prompt("/daily-update");
    for (let i = 0; i < 100 && captured.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(captured[2]?.prompt, "expanded resume updated");
    assert.match(captured[2].section, /openai\/gpt-4o/);
    await session.waitForIdle();
    const before = captured.length;
    writeFileSync(configPath, JSON.stringify({ ...config, orchestrator: "openai/not-a-real-model" }));
    await session.prompt("/run-day unavailable");
    assert.equal(captured.length, before);
    writeFileSync(configPath, "{");
    await session.prompt("/run-day broken");
    assert.equal(captured.length, before);
    await session.reload();
    await session.prompt("ordinary input");
    assert.equal(captured.length, before, "failed reload must block the next run");
  } finally {
    session?.dispose();
    for (const key of ["DOTFILES_DIR", "RUN_DAY_STATE_DIR", "RUN_DAY_DATE", "WIKI_DIR", "PI_SUBAGENT", "HOME", "PATH", "DECISIONS_DIR", "PI_SUB_STATE_DIR"]) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

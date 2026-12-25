import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import daily from "./index.ts";

// The stream boundary sees the exact Pi-to-provider context, but never opens a connection.
const install = join(homedir(), ".pi/agent/install/releases/1.11.0/node_modules/@earendil-works");
const sdkPath = join(install, "pi-coding-agent/dist/index.js");
const day = "2026-01-01";
const first = "SYNTHETIC_STATE_ALPHA_72831";
const second = "SYNTHETIC_STATE_BETA_94620";

async function fixture(enabled: boolean, run: (f: any) => Promise<void>) {
  const sdk = await import(sdkPath);
  const ai = await import(join(install, "pi-ai/dist/compat.js"));
  const root = mkdtempSync(join(tmpdir(), "daily-stable-prompt-"));
  const env = { ...process.env };
  Object.assign(process.env, { HOME: root, PATH: root, DOTFILES_DIR: root, RUN_DAY_STATE_DIR: join(root, "state"), RUN_DAY_DATE: day, WIKI_DIR: join(root, "wiki"), DECISIONS_DIR: root, PI_SUB_STATE_DIR: root });
  delete process.env.PI_SUBAGENT;
  if (enabled) process.env.PI_DAILY_STABLE_PROMPT = "1"; else delete process.env.PI_DAILY_STABLE_PROMPT;
  mkdirSync(join(root, "state"), { recursive: true });
  const state = join(root, "state", `${day}.md`);
  const owner = join(root, "state", `${day}.owner`);
  const setState = (marker: string, extra = "") => writeFileSync(state, `# run-day ${day}\nmax_agents: 3\nnotes:\n  ${marker}\n${extra}`);
  setState(first);
  let session: any;
  try {
    const settings = sdk.SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
    const runtime = await sdk.ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json") });
    await runtime.setRuntimeApiKey("openai", "offline-test-key");
    const model = ai.getModel("openai", "gpt-4.1");
    assert.ok(model);
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, extensionFactories: [daily] });
    await loader.reload();
    const manager = sdk.SessionManager.inMemory(root);
    ({ session } = await sdk.createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model, resourceLoader: loader, settingsManager: settings, sessionManager: manager, noTools: "all" }));
    const requests: any[] = [];
    session.agent.streamFunction = (_model: any, context: any) => { requests.push(structuredClone(context)); throw new Error("offline interception"); };
    await session.bindExtensions({ commandContextActions: { reload: async () => session.reload() } });
    writeFileSync(owner, `${manager.getSessionId()}\n`);
    const prompt = async () => {
      const count = requests.length;
      await session.prompt(`synthetic turn ${count}`).catch(() => {});
      assert.equal(requests.length, count + 1, "one intercepted provider request per turn");
      return requests.at(-1);
    };
    await run({ prompt, setState, owner, session, manager });
  } finally {
    session?.dispose();
    for (const key of ["HOME", "PATH", "DOTFILES_DIR", "RUN_DAY_STATE_DIR", "RUN_DAY_DATE", "WIKI_DIR", "DECISIONS_DIR", "PI_SUB_STATE_DIR", "PI_SUBAGENT", "PI_DAILY_STABLE_PROMPT"]) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
}

// Count fixture tokens in the provider context without assuming the extension's message type.
function count(value: unknown, marker: string) {
  return JSON.stringify(value).split(marker).length - 1;
}
function systems(request: any) {
  return request.messages.filter((m: any) => m.role === "system");
}
function assertCurrent(request: any, current: string, stale?: string) {
  assert.equal(count(request.messages, current), 1, "current state occurs once in provider context");
  assert.equal(count(systems(request), current), 0, "state is absent from every system message");
  if (stale) assert.equal(count(request.messages, stale), 0, "old state is not replayed");
}

test("opt-in keeps the provider system prefix stable as state changes, including large changes", { skip: !existsSync(sdkPath) }, async () => {
  await fixture(true, async ({ prompt, setState }: any) => {
    const a = await prompt();
    assertCurrent(a, first);
    const repeat = await prompt();
    assertCurrent(repeat, first);
    assert.deepEqual(systems(repeat), systems(a));
    setState(second, `  ${"large synthetic change ".repeat(1500)}\n`);
    const b = await prompt();
    assertCurrent(b, second, first);
    assert.deepEqual(systems(b), systems(a), "system prefix is byte-stable after a large update");
  });
});

test("opt-in removes state after loss of ownership", { skip: !existsSync(sdkPath) }, async () => {
  await fixture(true, async ({ prompt, owner }: any) => {
    const a = await prompt();
    assertCurrent(a, first);
    writeFileSync(owner, "other-synthetic-session\n");
    const b = await prompt();
    assert.equal(count(b.messages, first), 0);
    // Ownership is a policy change: Pi must revoke the owner-only pointer.
    assert.equal(systems(b).at(-1).sections.daily_run_state, null);
  });
});

test("opt-in reconstructs current state after extension reload", { skip: !existsSync(sdkPath) }, async () => {
  await fixture(true, async ({ prompt, setState, session }: any) => {
    const a = await prompt();
    assertCurrent(a, first);
    setState(second);
    await session.reload();
    const b = await prompt();
    assertCurrent(b, second, first);
    assert.deepEqual(systems(b), systems(a));
  });
});

test("default-off control retains run state in the system prompt", { skip: !existsSync(sdkPath) }, async () => {
  await fixture(false, async ({ prompt }: any) => {
    const request = await prompt();
    assert.equal(count(systems(request), first), 1);
  });
});

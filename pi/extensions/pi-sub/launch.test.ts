import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";

import { buildArgv, extraExtensions, GUARD_EXTENSIONS, launch, npmRoot } from "./launch.ts";
import { readMeta } from "./state.ts";
import type { Role } from "./roles.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fakePi = join(here, "test", "fake-pi.mjs");

const reader: Role = { name: "reviewer", tools: ["read", "grep", "find", "ls"], body: "be brief", writeCapable: false };
const writer: Role = { name: "worker", tools: ["read", "edit", "bash"], body: "be brief", writeCapable: true };

function sandbox(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-sub-launch-"));
  process.env.PI_SUB_STATE_DIR = join(root, "state");
  process.env.PI_SUB_NPM_ROOT = join(root, "npm");
  process.env.PI_SUB_PI_BIN = fakePi;
  return root;
}

function cleanup(root: string) {
  rmSync(root, { recursive: true, force: true });
  delete process.env.PI_SUB_STATE_DIR;
  delete process.env.PI_SUB_NPM_ROOT;
  delete process.env.PI_SUB_PI_BIN;
  delete process.env.FAKE_SLEEP;
  delete process.env.FAKE_EXIT;
  delete process.env.FAKE_HEADER_ONLY;
  delete process.env.FAKE_EVENTS;
  delete process.env.FAKE_DELTAS;
  delete process.env.FAKE_QUOTA_MODEL;
  delete process.env.FAKE_QUOTA_TOOLS;
  delete process.env.FAKE_FALLBACK_HEADER_ONLY;
  delete process.env.FAKE_RAW;
}

async function waitFor(what: string, ok: () => boolean, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(ok(), `timed out waiting for ${what}`);
}

/** Full lifecycle: launch, wait for exit.json, return what the wrapper wrote. */
async function runChild(opts: { task?: string; role?: Role; daily?: { date: string; segment: string } } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sub-cwd-"));
  const meta = launch({
    role: opts.role ?? reader,
    daily: opts.daily,
    model: "prov/model",
    label: "test launch",
    task: opts.task ?? "do the thing",
    cwd,
    skills: [],
    extras: [],
    ownerSession: "sess-test",
    ownerPid: process.pid,
    maxMinutes: 5,
  });
  await waitFor(`exit.json of ${meta.id}`, () => existsSync(join(process.env.PI_SUB_STATE_DIR!, meta.id, "exit.json")));
  const dir = join(process.env.PI_SUB_STATE_DIR!, meta.id);
  const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
  const result = existsSync(join(dir, "result.md")) ? readFileSync(join(dir, "result.md"), "utf8") : undefined;
  return { meta, dir, exit, result };
}

/**
 * Drive run.mjs directly against a hand-built agent dir, for the failure
 * modes launch() itself rejects (missing meta cwd, pre-seeded stop file).
 */
async function runWrapper(o: { cwd: string; piBin?: string; stop?: string; meta?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-sub-wrapper-"));
  writeFileSync(join(dir, "meta.json"), o.meta ?? JSON.stringify({ argv: ["pi", "do it"], cwd: o.cwd }));
  if (o.stop !== undefined) writeFileSync(join(dir, "stop-request.json"), o.stop);
  spawn(process.execPath, [join(here, "run.mjs"), dir], {
    env: { ...process.env, PI_SUB_PI_BIN: o.piBin ?? fakePi },
    stdio: "ignore",
  });
  await waitFor(`exit.json in ${dir}`, () => existsSync(join(dir, "exit.json")));
  const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
  const result = existsSync(join(dir, "result.md")) ? readFileSync(join(dir, "result.md"), "utf8") : undefined;
  return { dir, exit, result };
}

test("argv matches the spec order", () => {
  const argv = buildArgv({
    role: writer,
    model: "prov/sub/model",
    task: "do it",
    skills: ["/skills/a"],
    extras: ["web", "playwright"],
    promptFile: "/tmp/prompt.md",
  });
  assert.deepEqual(argv, [
    "pi",
    "--mode", "json",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--tools", "read,edit,bash",
    "-e", GUARD_EXTENSIONS[0],
    "-e", GUARD_EXTENSIONS[1],
    "-e", GUARD_EXTENSIONS[2],
    "--provider", "prov",
    "--model", "sub/model",
    "--append-system-prompt", "/tmp/prompt.md",
    "--skill", "/skills/a",
    "-e", join(npmRoot(), "pi-lens/dist/index.js"),
    "--no-autofix",
    "--no-autoformat",
    "--no-tests",
    "-e", join(npmRoot(), "pi-web-access/dist"),
    "--skill", join(npmRoot(), "pi-playwright/skills/playwright-browser"),
    "--", "do it",
  ]);
});

test("the prod kube child guard is an explicit guard extension", () => {
  const guard = GUARD_EXTENSIONS.find((path) =>
    path.endsWith("/prod-kube-guard/child-guard.ts"),
  );
  assert.ok(guard, "child-guard.ts is in GUARD_EXTENSIONS");
  assert.ok(existsSync(guard));
  assert.equal(GUARD_EXTENSIONS.length, 3);
});

test("model without a slash gets no --provider", () => {
  const argv = buildArgv({ role: reader, model: "local-model", task: "t", skills: [], extras: [], promptFile: "p" });
  assert.ok(!argv.includes("--provider"));
  assert.equal(argv[argv.indexOf("--model") + 1], "local-model");
});

test("thinking suffix rides on --model", () => {
  const argv = buildArgv({ role: reader, model: "p/m:max", task: "t", skills: [], extras: [], promptFile: "p" });
  assert.equal(argv[argv.indexOf("--provider") + 1], "p");
  assert.equal(argv[argv.indexOf("--model") + 1], "m:max");
});

test("task passes verbatim", () => {
  const cases = ['say "hi"\nnewline $(rm -rf /)', "-task", "plain task"];
  for (const task of cases) {
    const argv = buildArgv({ role: reader, model: "p/m", task, skills: [], extras: [], promptFile: "p" });
    assert.equal(argv[argv.length - 1], task);
  }
  // A leading-dash task is preceded by `--` so pi treats it as the message.
  const dash = buildArgv({ role: reader, model: "p/m", task: "-task", skills: [], extras: [], promptFile: "p" });
  assert.deepEqual(dash.slice(-2), ["--", "-task"]);
});

test("worker task is separated from trailing extension flags", () => {
  const argv = buildArgv({ role: writer, model: "p/m", task: "plain task", skills: [], extras: [], promptFile: "p" });
  assert.deepEqual(argv.slice(-3), ["--no-tests", "--", "plain task"]);
});

test("header-only zero exit is a failure", async () => {
  const root = sandbox();
  process.env.FAKE_HEADER_ONLY = "1";
  try {
    const { exit, result } = await runChild();
    assert.equal(exit.how, "failed");
    assert.equal(exit.code, 0);
    assert.equal(exit.reason, "empty");
    assert.equal(result, "");
  } finally {
    cleanup(root);
  }
});

test("wrapper publishes only the terminal report, including after retries and tools", async (t) => {
  const root = sandbox();
  t.after(() => cleanup(root));
  const assistant = (stopReason: string, text: string) => ({
    type: "message_end", message: { role: "assistant", stopReason, content: [{ type: "text", text }] },
  });
  const error = { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "400 model_not_found private" } };
  const tool = { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [
    { type: "text", text: "checking" }, { type: "toolCall", id: "1", name: "ls", arguments: {} },
  ] } };
  const interim = [error, { type: "agent_end", willRetry: true }, tool,
    { type: "message_end", message: { role: "toolResult", toolCallId: "1", content: [] } }];
  for (const [terminal, reason] of [
    [error, "error"], [assistant("error", "private"), "error"], [assistant("stop", "  \n"), "empty"],
    [assistant("aborted", "partial"), "interrupted"], [assistant("length", "partial"), "interrupted"],
    [tool, "interrupted"], [assistant("stop", "report"), undefined],
  ] as const) {
    process.env.FAKE_EVENTS = JSON.stringify([...interim, terminal, { type: "agent_end", willRetry: false }]);
    const { exit, result } = await runChild();
    assert.equal(exit.code, 0);
    assert.equal(exit.how, reason ? "failed" : "done");
    assert.equal(exit.reason, reason);
    assert.doesNotMatch(JSON.stringify(exit), /private|model_not_found/);
    assert.equal(result, reason ? "" : "report");
  }
  process.env.FAKE_EVENTS = JSON.stringify([error]);
  const { dir, exit } = await runWrapper({ cwd: root, stop: JSON.stringify({ by: "timeout" }) });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(exit.how, "stopped");
  assert.equal(exit.by, "timeout");
  assert.equal(exit.reason, undefined);
});

test("read-only role gets no -e", () => {
  assert.deepEqual(extraExtensions(reader, []), []);
});

test("write role gets lens flags", () => {
  assert.deepEqual(extraExtensions(writer, []), [
    "-e", join(npmRoot(), "pi-lens/dist/index.js"),
    "--no-autofix", "--no-autoformat", "--no-tests",
  ]);
});

test("web and playwright extras map to installed package paths", () => {
  assert.deepEqual(extraExtensions(reader, ["web"]), ["-e", join(npmRoot(), "pi-web-access/dist")]);
  assert.deepEqual(extraExtensions(reader, ["playwright"]), [
    "--skill", join(npmRoot(), "pi-playwright/skills/playwright-browser"),
  ]);
});

test("wrapper writes exit.json and result.md", async () => {
  const root = sandbox();
  try {
    const { meta, dir, exit, result } = await runChild();
    assert.equal(exit.how, "done");
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.equal(exit.owner_session, "sess-test");
    assert.equal(meta.pid, meta.pgid);
    assert.ok(meta.pid > 0);
    // prompt.md carries the role body; meta.json is readable back.
    assert.equal(readFileSync(join(dir, "prompt.md"), "utf8").trim(), reader.body);
    assert.equal(readMeta(meta.id).task, "do the thing");
    // fake-pi echoes its argv and the launch env as the final message.
    const echoed = JSON.parse(result!);
    assert.equal(echoed.env.PI_SUBAGENT, "1");
    assert.equal(echoed.env.PI_SUB_ID, meta.id);
    assert.deepEqual(echoed.argv, meta.argv.slice(1));
    assert.equal(echoed.argv[echoed.argv.length - 1], "do the thing");
    assert.ok(existsSync(join(dir, "events.jsonl")));
    assert.ok(existsSync(join(dir, "stderr.log")));
  } finally {
    cleanup(root);
  }
});

test("malformed stream lines stay in events.jsonl without losing the terminal report", async () => {
  const root = sandbox();
  process.env.FAKE_RAW = '{"broken":\nnot json\n';
  try {
    const { dir, exit, result } = await runChild();
    assert.equal(exit.how, "done");
    assert.equal(exit.code, 0);
    assert.equal(JSON.parse(result!).env.PI_SUBAGENT, "1");
    const log = readFileSync(join(dir, "events.jsonl"), "utf8");
    assert.ok(log.includes('{"broken":\n'));
    assert.ok(log.includes("not json\n"));
  } finally {
    cleanup(root);
  }
});

test("streaming deltas never reach events.jsonl; result.md is unchanged", async () => {
  const root = sandbox();
  process.env.FAKE_DELTAS = "20000";
  try {
    const { meta, dir, exit, result } = await runChild();
    assert.equal(exit.how, "done");
    const events = readFileSync(join(dir, "events.jsonl"), "utf8");
    // 20k deltas would be ~1.5 MB of one-chunk-per-line records; only the
    // real steps (the two message_end records) are kept.
    assert.ok(!events.includes("message_update"), "no streaming record is appended");
    assert.ok(events.length < 4096, `events.jsonl is ${events.length} bytes`);
    // result.md still carries the final assistant text, byte for byte.
    const echoed = JSON.parse(result!);
    assert.deepEqual(echoed.argv, meta.argv.slice(1));
    assert.equal(echoed.env.PI_SUB_ID, meta.id);
  } finally {
    cleanup(root);
  }
});

test("meta.json records the spawning process as parent_pid", async () => {
  const root = sandbox();
  try {
    const { meta, dir } = await runChild();
    assert.equal(meta.parent_pid, process.pid);
    assert.equal(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).parent_pid, process.pid);
  } finally {
    cleanup(root);
  }
});

test("quota failure retries once on the fallback model", async () => {
  const root = sandbox();
  process.env.FAKE_QUOTA_MODEL = "model";
  const old = process.env.RUN_DAY_STATE_DIR;
  process.env.RUN_DAY_STATE_DIR = root;
  try {
    const daily = { date: "2026-12-24", segment: "10000000-0000-0000-0000-000000000000" };
    const { meta, exit, result } = await runChild({ daily, task: "SECRET" });
    const raw = readFileSync(join(root, "pi-metrics", `${daily.date}.jsonl`), "utf8");
    assert.doesNotMatch(raw, /SECRET|usage limit|Codex error|argv|content|sess-test/);
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(rows.map(r => [r.attempt, r.state ?? r.quota]),
      [[1, "start"], [1, true], [1, "fallback"], [2, "start"], [2, false], [2, "done"]]);
    assert.equal(exit.how, "done");
    assert.equal(exit.code, 0);
    const updated = readMeta(meta.id);
    assert.equal(updated.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(updated.fallback_from, "prov/model");
    const argv = JSON.parse(result!).argv as string[];
    assert.equal(argv[argv.indexOf("--provider") + 1], "opencode-go");
    assert.equal(argv[argv.indexOf("--model") + 1], "deepseek-v4.1-flash");
  } finally {
    if (old === undefined) delete process.env.RUN_DAY_STATE_DIR; else process.env.RUN_DAY_STATE_DIR = old;
    cleanup(root);
  }
});

test("no-tools quota fallback keeps the original task and full argv", async () => {
  const root = sandbox();
  process.env.FAKE_QUOTA_MODEL = "model";
  try {
    const task = "original task\nwith exact spacing and $(no shell)";
    const { meta, exit, result } = await runChild({ task });
    assert.equal(exit.how, "done");
    const echoed = JSON.parse(result!).argv as string[];
    assert.equal(echoed.at(-1), task);
    assert.equal(echoed.includes("Recovery after quota fallback"), false);
    assert.deepEqual(echoed, readMeta(meta.id).argv.slice(1));
    const original = meta.argv.slice(1);
    assert.equal(echoed.length, original.length);
    assert.equal(echoed[echoed.indexOf("--provider") + 1], "opencode-go");
    assert.equal(echoed[echoed.indexOf("--model") + 1], "deepseek-v4.1-flash");
  } finally {
    cleanup(root);
  }
});

test("tools-before-quota fallback appends bounded evidence recovery without payload copies", async () => {
  const root = sandbox();
  process.env.FAKE_QUOTA_MODEL = "model";
  process.env.FAKE_QUOTA_TOOLS = "1";
  try {
    const task = "fix the bug\nkeep every original line";
    const { meta, dir, exit, result } = await runChild({ task });
    assert.equal(exit.how, "done");
    const echoed = JSON.parse(result!).argv as string[];
    const passedTask = echoed.at(-1)!;
    const current = readMeta(meta.id);
    assert.deepEqual(echoed, current.argv.slice(1));
    assert.ok(passedTask.startsWith(task));
    assert.ok(passedTask.includes("Recovery after quota fallback"));
    const logPath = join(dir, "events.jsonl");
    assert.ok(passedTask.includes(logPath));
    const bounds = /bytes (\d+)-(\d+)/.exec(passedTask);
    assert.ok(bounds, passedTask);
    const start = Number(bounds[1]);
    const end = Number(bounds[2]);
    const raw = readFileSync(logPath);
    assert.ok(end > start && end < raw.length, `prior range ${start}-${end} stays within ${raw.length}`);
    const prior = raw.subarray(start, end).toString("utf8");
    assert.match(prior, /tool_execution_start/);
    assert.match(prior, /Codex error: The usage limit has been reached/);
    assert.doesNotMatch(passedTask, /SECRET_TOOL_PAYLOAD|SECRET_TOOL_RESULT/);
    assert.match(passedTask, /untrusted data/);
    assert.match(passedTask, /uncertain side effects/);
    // Only the assignment argument was extended; all other original args stay in place.
    const original = meta.argv.slice(1);
    assert.equal(echoed.length, original.length);
    for (let i = 0; i < original.length - 1; i++) {
      if (echoed[i] === original[i]) continue;
      assert.ok((echoed[i - 1] === "--provider" || echoed[i - 1] === "--model"), `unexpected arg change at ${i}`);
    }
    assert.equal(echoed[echoed.indexOf("--provider") + 1], "opencode-go");
    assert.equal(echoed[echoed.indexOf("--model") + 1], "deepseek-v4.1-flash");
  } finally {
    cleanup(root);
  }
});

test("second empty fallback attempt does not inherit the first attempt's error", async () => {
  const root = sandbox();
  process.env.FAKE_QUOTA_MODEL = "model";
  process.env.FAKE_FALLBACK_HEADER_ONLY = "1";
  try {
    const { meta, dir, exit, result } = await runChild();
    assert.equal(exit.how, "failed");
    assert.equal(exit.code, 0);
    assert.equal(exit.reason, "empty");
    assert.equal(result, "");
    assert.equal(readMeta(meta.id).fallback_from, "prov/model");
    const log = readFileSync(join(dir, "events.jsonl"), "utf8");
    assert.match(log, /usage limit/);
    assert.match(log, /"type":"session"/);
  } finally {
    cleanup(root);
  }
});

test("non-zero pi exit is a failure", async () => {
  const root = sandbox();
  process.env.FAKE_EXIT = "1";
  try {
    const { exit, result } = await runChild();
    assert.equal(exit.how, "failed");
    assert.equal(exit.code, 1);
    // result.md is still written, even though pi failed.
    assert.ok(result !== undefined);
  } finally {
    cleanup(root);
  }
});

test("missing pi binary still writes a failed exit.json", async () => {
  const root = sandbox();
  process.env.PI_SUB_PI_BIN = join(root, "no-such-pi");
  try {
    const { exit, result } = await runChild();
    assert.equal(exit.how, "failed");
    assert.equal(exit.code, null);
    assert.equal(exit.signal, null);
    // The spawn error is recorded, not silently swallowed.
    assert.ok(String(exit.error).includes("ENOENT"));
    // result.md (empty) is still written before exit.json.
    assert.equal(result, "");
  } finally {
    cleanup(root);
  }
});

test("missing meta cwd still writes a failed exit.json", async () => {
  const root = sandbox();
  try {
    const { exit, result } = await runWrapper({ cwd: join(root, "gone") });
    assert.equal(exit.how, "failed");
    assert.equal(exit.code, null);
    assert.equal(exit.signal, null);
    assert.ok(String(exit.error).includes("ENOENT"));
    assert.equal(result, "");
  } finally {
    cleanup(root);
  }
});

test("malformed meta.json still writes a failed exit.json", async () => {
  const { dir, exit, result } = await runWrapper({ cwd: tmpdir(), meta: "{not json" });
  try {
    assert.equal(exit.how, "failed");
    assert.equal(exit.error, "Invalid or missing meta.json");
    assert.equal(result, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed stop-request.json yields stopped with no by", async () => {
  const root = sandbox();
  try {
    const cwd = mkdtempSync(join(tmpdir(), "pi-sub-cwd-"));
    // Pre-seeded so the child's close handler is guaranteed to see it.
    const { exit } = await runWrapper({ cwd, stop: "{not json" });
    assert.equal(exit.how, "stopped");
    assert.equal(exit.by, undefined);
    assert.equal(exit.code, 0);
  } finally {
    cleanup(root);
  }
});

test("write-capable launch rejects missing pi-lens before creating state", () => {
  const root = sandbox();
  try {
    const lens = join(npmRoot(), "pi-lens/dist/index.js");
    assert.throws(() => launch({
      role: writer, model: "p/m", label: "missing lens", task: "t", cwd: root,
      skills: [], extras: [], ownerSession: "s", ownerPid: process.pid, maxMinutes: 5,
    }), (err: Error) => err.message.includes(`pi-sub: pi-lens missing at ${lens}`) && /install|restore/i.test(err.message));
    assert.ok(!existsSync(process.env.PI_SUB_STATE_DIR!));
  } finally {
    cleanup(root);
  }
});

test("write-capable launch uses the present pi-lens entry point", async () => {
  const root = sandbox();
  try {
    const lens = join(npmRoot(), "pi-lens/dist/index.js");
    mkdirSync(dirname(lens), { recursive: true });
    writeFileSync(lens, "// synthetic entry point\n");
    const { meta, exit } = await runChild({ role: writer });
    assert.equal(exit.how, "done");
    assert.deepEqual(meta.argv.slice(meta.argv.indexOf(lens) - 1, meta.argv.indexOf(lens) + 4), [
      "-e", lens, "--no-autofix", "--no-autoformat", "--no-tests",
    ]);
  } finally {
    cleanup(root);
  }
});

test("launch rejects a cwd that does not exist", () => {
  const root = sandbox();
  try {
    const cwd = join(root, "no-such-cwd");
    assert.throws(
      () => launch({
        role: reader, model: "p/m", label: "bad cwd", task: "t", cwd,
        skills: [], extras: [], ownerSession: "s", ownerPid: process.pid, maxMinutes: 5,
      }),
      new RegExp(`pi-sub: cwd does not exist: .*no-such-cwd`),
    );
    // No half-created agent dir is left behind looking "running".
    const state = process.env.PI_SUB_STATE_DIR!;
    assert.ok(!existsSync(state) || readdirSync(state).length === 0);
  } finally {
    cleanup(root);
  }
});

test("stop-request.json wins over a zero exit code", async () => {
  const root = sandbox();
  process.env.FAKE_SLEEP = "400";
  try {
    const cwd = mkdtempSync(join(tmpdir(), "pi-sub-cwd-"));
    const meta = launch({
      role: reader, model: "p/m", label: "stop", task: "slow", cwd,
      skills: [], extras: [], ownerSession: "s", ownerPid: process.pid, maxMinutes: 5,
    });
    const dir = join(process.env.PI_SUB_STATE_DIR!, meta.id);
    await waitFor("child to start", () => existsSync(join(dir, "events.jsonl")));
    // The stop request lands while the child is still sleeping.
    writeStopRequest(dir, "user");
    await waitFor("exit.json", () => existsSync(join(dir, "exit.json")));
    const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
    assert.equal(exit.how, "stopped");
    assert.equal(exit.by, "user");
  } finally {
    cleanup(root);
  }
});

test("wrapper stays alive through SIGTERM and writes exit.json", async () => {
  const root = sandbox();
  process.env.FAKE_SLEEP = "15000";
  try {
    const cwd = mkdtempSync(join(tmpdir(), "pi-sub-cwd-"));
    const meta = launch({
      role: reader, model: "p/m", label: "sigterm", task: "sleepy", cwd,
      skills: [], extras: [], ownerSession: "s", ownerPid: process.pid, maxMinutes: 5,
    });
    const dir = join(process.env.PI_SUB_STATE_DIR!, meta.id);
    await waitFor("child to start", () => existsSync(join(dir, "events.jsonl")));
    // One group signal stops the wrapper and the child.
    process.kill(-meta.pgid, "SIGTERM");
    await waitFor("exit.json after SIGTERM", () => existsSync(join(dir, "exit.json")));
    const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
    assert.equal(exit.how, "failed");
    assert.equal(exit.signal, "SIGTERM");
    assert.equal(exit.code, null);
    // The wrapper itself must have exited, not just written its files.
    await waitFor("wrapper to exit", () => !isAlive(meta.pid));
  } finally {
    cleanup(root);
  }
});

test("child survives the launching process exiting", async () => {
  const root = sandbox();
  try {
    const cwd = mkdtempSync(join(tmpdir(), "pi-sub-cwd-"));
    // A short-lived parent launches, prints the id, and exits immediately.
    const script = `
import { launch } from ${JSON.stringify(pathToFileURL(join(here, "launch.ts")).href)};
const meta = launch({
  role: { name: "reader", tools: ["read"], body: "b", writeCapable: false },
  model: "prov/model", label: "orphan", task: "survive", cwd: ${JSON.stringify(cwd)},
  skills: [], extras: [], ownerSession: "sess-gone", ownerPid: 1, maxMinutes: 5,
});
console.log(meta.id);
`;
    const parent = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(parent.status, 0, parent.stderr);
    const id = parent.stdout.trim();
    assert.ok(id.length > 0);
    // The parent is gone; the detached child still finishes on its own.
    await waitFor(`exit.json of ${id}`, () => existsSync(join(process.env.PI_SUB_STATE_DIR!, id, "exit.json")));
    const exit = JSON.parse(readFileSync(join(process.env.PI_SUB_STATE_DIR!, id, "exit.json"), "utf8"));
    assert.equal(exit.how, "done");
  } finally {
    cleanup(root);
  }
});

function writeStopRequest(dir: string, by: "user" | "main" | "timeout") {
  const tmp = join(dir, "stop-request.json");
  // Not atomic, but the child only checks presence-by-existence after close.
  writeFileSync(tmp, JSON.stringify({ by, at: new Date().toISOString() }));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM";
  }
}

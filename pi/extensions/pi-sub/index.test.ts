import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

import piSub, { resolvePath } from "./index.ts";
import { ordinalOf, readEvents } from "./helpers.ts";
import { deliverPending, parseWakeDetails, WAKE_CUSTOM_TYPE, wakeMessage } from "./runtime.ts";
import { isDelivered, listAgents, readExit, readMeta, stateDir, writeMeta, type Exit, type Meta } from "./state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fakePi = join(here, "test", "fake-pi.mjs");

function sandbox(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "pi-sub-index-"));
  mkdirSync(join(root, "agents"), { recursive: true });
  writeFileSync(
    join(root, "agents", "worker.md"),
    "---\nname: worker\ndescription: A fixture role.\ntools: read, grep\n---\n\nWork.\n",
  );
  process.env.PI_SUB_STATE_DIR = join(root, "state");
  process.env.PI_SUB_NPM_ROOT = join(root, "npm");
  process.env.PI_SUB_PI_BIN = fakePi;
  process.env.PI_SUB_AGENTS_DIR = join(root, "agents");
  // The ambient process may itself be a pi-sub child (PI_SUBAGENT=1); the
  // extension under test must register as a main session regardless.
  const savedSubagent = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const key of ["PI_SUB_STATE_DIR", "PI_SUB_NPM_ROOT", "PI_SUB_PI_BIN", "PI_SUB_AGENTS_DIR", "FAKE_SLEEP"]) {
      delete process.env[key];
    }
    if (savedSubagent === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = savedSubagent;
  });
  return root;
}

/** Stub `pi` that records registerTool / on / sendMessage / setActiveTools. */
function stubPi() {
  const tools: any[] = [];
  const handlers: Record<string, any> = {};
  const sent: { message: any; options: any }[] = [];
  const setActiveCalls: string[][] = [];
  const shortcuts: Record<string, any> = {};
  const commands: Record<string, any> = {};
  let active: string[] = [];
  const pi: any = {
    registerTool: (t: any) => tools.push(t),
    registerShortcut: (key: string, opts: any) => (shortcuts[key] = opts),
    registerCommand: (name: string, opts: any) => (commands[name] = opts),
    on: (event: string, handler: any) => {
      handlers[event] = handler;
    },
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      setActiveCalls.push(names);
      active = [...names];
    },
  };
  return { pi, tools, handlers, sent, setActiveCalls, shortcuts, commands, setActive: (names: string[]) => (active = [...names]) };
}

const model = (provider: string, id: string) => ({ provider, id });

/** Stub ctx: session sess-main, scoped to p/m, with q/n available but unscoped. */
function stubCtx(cwd: string, over: Record<string, unknown> = {}): any {
  return {
    cwd,
    sessionManager: { getSessionId: () => "sess-main" },
    scopedModels: [{ model: model("p", "m") }],
    model: model("p", "m"),
    modelRegistry: { getAvailable: () => [model("p", "m"), model("q", "n")] },
    ...over,
  };
}

async function exec(tool: any, params: any, ctx: any) {
  return tool.execute("call-1", params, undefined, undefined, ctx);
}

function text(result: any): string {
  return result.content.map((c: any) => c.text).join("\n");
}

/** A pid far beyond the system limit: alive() must report it dead. */
const DEAD_PID = 4_194_304;

/** The ambient process may be a pi-sub child; tests of the main path must not see that. */
function clearSubagentEnv(t: test.TestContext): void {
  const saved = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = saved;
  });
}

const exit = (how: Exit["how"], by?: Exit["by"]): Exit => ({
  code: 0,
  signal: null,
  ended_at: "2026-10-14T10:30:00Z",
  how,
  ...(by !== undefined ? { by } : {}),
});

function meta(overrides: Partial<Meta> = {}): Meta {
  return {
    id: "20261014-100000-00aa",
    role: "worker",
    model: "p/m",
    label: "fixture",
    task: "do it",
    cwd: "/tmp",
    skills: [],
    extras: [],
    pid: 1111,
    pgid: 1111,
    started_at: "2026-10-14T10:00:00Z",
    owner_session: "sess-main",
    owner_pid: 2222,
    idle_minutes: 0,
    max_minutes: 30,
    argv: ["pi", "do it"],
    ...overrides,
  };
}

function mark(id: string, files: { exit?: Exit; delivered?: boolean } = {}) {
  const dir = join(stateDir(), id);
  if (files.exit !== undefined) writeFileSync(join(dir, "exit.json"), JSON.stringify(files.exit));
  if (files.delivered) writeFileSync(join(dir, "delivered"), "");
}

async function waitFor(what: string, ok: () => boolean, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(ok(), `timed out waiting for ${what}`);
}

/** Launch tests: the detached wrapper must finish writing before t.after removes the state dir. */
async function waitForExit(id: string): Promise<void> {
  await waitFor(`exit.json of ${id}`, () => existsSync(join(stateDir(), id, "exit.json")), 5000);
}

test("registers nothing under PI_SUBAGENT", (t) => {
  const saved = process.env.PI_SUBAGENT;
  process.env.PI_SUBAGENT = "1";
  try {
    const { pi, tools, handlers } = stubPi();
    piSub(pi);
    assert.equal(tools.length, 0);
    assert.equal(Object.keys(handlers).length, 0);
  } finally {
    if (saved === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = saved;
  }
});

test("registers the five tools and the lifecycle handlers", (t) => {
  clearSubagentEnv(t);
  const { pi, tools, handlers } = stubPi();
  piSub(pi);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["subagent", "subagent_stop", "subagent_result", "subagent_adopt", "subagent_handoff"],
  );
  for (const event of ["session_start", "before_agent_start", "session_shutdown"]) {
    assert.equal(typeof handlers[event], "function", `${event} handler`);
  }
});

test("subagent description advertises parallel launches with no concurrency cap", (t) => {
  clearSubagentEnv(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  assert.match(tools[0].description, /parallel/i);
  assert.match(tools[0].description, /sibling calls in the same message/i);
  assert.match(tools[0].description, /no concurrency cap/i);
});

test("rejects an unlisted model without spawning", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root);
  await assert.rejects(
    exec(tools[0], { role: "worker", model: "q/n", task: "t" }, ctx),
    /model "q\/n" is not in this session's live model list.*p\/m/,
  );
  assert.equal(listAgents().length, 0);
});

test("rejects an unlisted base model even with a thinking suffix", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await assert.rejects(
    exec(tools[0], { role: "worker", model: "q/n:max", task: "t" }, stubCtx(root)),
    /model "q\/n:max" is not in this session's live model list/,
  );
  assert.equal(listAgents().length, 0);
});

test("accepts a thinking suffix on a listed model", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await exec(tools[0], { role: "worker", model: "p/m:max", task: "t" }, stubCtx(root));
  const m = listAgents()[0];
  assert.ok(m, "agent launched");
  assert.equal(m.model, "p/m:max");
  await waitForExit(m.id);
});

test("rejects an unknown role with the available list", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await assert.rejects(
    exec(tools[0], { role: "nope", model: "p/m", task: "t" }, stubCtx(root)),
    /unknown role "nope"; available: worker/,
  );
  assert.equal(listAgents().length, 0);
});

test("rejects an extra outside web and playwright", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await assert.rejects(
    exec(tools[0], { role: "worker", model: "p/m", task: "t", with: ["web", "vim"] }, stubCtx(root)),
    /unknown extra "vim"/,
  );
  assert.equal(listAgents().length, 0);
});

test("skills resolve by name from pi's skills dir or as paths; unknown ones fail", async (t) => {
  const root = sandbox(t);
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "skills", "commit-msg"), { recursive: true });
  mkdirSync(join(root, "local-skill"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  });
  const { pi, tools } = stubPi();
  piSub(pi);
  await assert.rejects(
    exec(tools[0], { role: "worker", model: "p/m", task: "t", skills: ["nope"] }, stubCtx(root)),
    /skill not found: nope/,
  );
  assert.equal(listAgents().length, 0);
  await exec(tools[0], { role: "worker", model: "p/m", task: "t", skills: ["commit-msg", "./local-skill"] }, stubCtx(root));
  const m = listAgents()[0];
  assert.deepEqual(m.skills, [join(agentDir, "skills", "commit-msg"), join(root, "local-skill")]);
  await waitForExit(m.id);
});

test("rejects a missing cwd without spawning", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await assert.rejects(
    exec(tools[0], { role: "worker", model: "p/m", task: "t", cwd: join(root, "no-such-cwd") }, stubCtx(root)),
    /cwd does not exist/,
  );
  assert.equal(listAgents().length, 0);
});

test("launch returns the id and the agent folder", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const result = await exec(
    tools[0],
    { role: "worker", model: "p/m", task: "do the thing", label: "mine", idle_minutes: 5, max_minutes: 9 },
    stubCtx(root),
  );
  const agents = listAgents();
  assert.equal(agents.length, 1);
  const m = agents[0];
  assert.equal(m.owner_session, "sess-main");
  assert.equal(m.idle_minutes, 5);
  assert.equal(m.max_minutes, 9);
  assert.match(text(result), new RegExp(`#1 worker \\(p/m\\) .* · mine`));
  assert.ok(text(result).includes(m.id), "id in result");
  assert.ok(text(result).includes(join(stateDir(), m.id)), "folder in result");
  assert.match(text(result), /woken when it finishes; do not poll/);
  assert.ok(existsSync(join(stateDir(), m.id, "meta.json")));
  await waitForExit(m.id);
});

test("defaults: idle flagging after 10 minutes, a 60-minute cap, cwd from the session", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await exec(tools[0], { role: "worker", model: "p/m", task: "t" }, stubCtx(root));
  const m = listAgents()[0];
  assert.equal(m.idle_minutes, 10);
  assert.equal(m.max_minutes, 60);
  assert.equal(m.cwd, root);
  await waitForExit(m.id);
});

test("explicit 0 disables idle flagging and the hard cap", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  await exec(tools[0], { role: "worker", model: "p/m", task: "t", idle_minutes: 0, max_minutes: 0 }, stubCtx(root));
  const m = listAgents()[0];
  assert.equal(m.idle_minutes, 0);
  assert.equal(m.max_minutes, 0);
  await waitForExit(m.id);
});

test("the launch result and the wake message show the same #N", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root);
  const result = await exec(tools[0], { role: "worker", model: "p/m", task: "t", label: "mine" }, ctx);
  const m = listAgents()[0];
  assert.match(text(result), /#1 worker \(p\/m\) started/);
  // A sibling whose id sorts first but that started later: #N follows
  // started_at, so the launched agent stays #1 in the wake message too.
  writeMeta(
    meta({ id: "20261013-000000-00zz", started_at: new Date(Date.parse(m.started_at) + 60_000).toISOString(), pid: DEAD_PID }),
  );
  await waitForExit(m.id);
  const sent: string[] = [];
  deliverPending("sess-main", (msg) => sent.push(msg));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /\[pi-sub\] #1 worker \(p\/m\) done .* · mine/);
});

test("readEvents skips only unparseable lines, keeping the rest", (t) => {
  const root = sandbox(t);
  const m = meta({ id: "20261014-100000-20ev", pid: DEAD_PID });
  writeMeta(m);
  const ev = (txt: string) =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: txt }] } });
  // A bad line mid-file and a truncated trailing line (expected while the
  // child is mid-append): both are skipped, the good ones survive.
  writeFileSync(
    join(stateDir(), m.id, "events.jsonl"),
    [ev("first"), `{"type":"mess`, ev("second"), `{"trailing partial`].join("\n") + "\n",
  );
  const evts = readEvents(m.id) as any[];
  assert.deepEqual(
    evts.map((e) => e.message.content[0].text),
    ["first", "second"],
  );
});

test("readEvents reads only a bounded tail of a large events.jsonl", (t) => {
  const root = sandbox(t);
  const m = meta({ id: "20261014-100000-21big", pid: DEAD_PID });
  writeMeta(m);
  const ev = (txt: string) =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: txt }] } });
  // ~450 KB: the oldest record is far outside the last 256 KB.
  const lines = [ev("oldest")];
  for (let i = 0; i < 400; i++) lines.push(ev(`${i} ${"p".repeat(1000)}`));
  lines.push(ev("newest"));
  const path = join(stateDir(), m.id, "events.jsonl");
  writeFileSync(path, lines.join("\n") + "\n");
  assert.ok(readFileSync(path).length > 400_000);

  const original = fs.readSync;
  let bytes = 0;
  fs.readSync = ((...args: any[]) => {
    const n = (original as any)(...args);
    bytes += n;
    return n;
  }) as typeof fs.readSync;
  syncBuiltinESMExports();
  try {
    const evts = readEvents(m.id) as any[];
    assert.equal(evts[evts.length - 1].message.content[0].text, "newest", "the newest record is there");
    assert.ok(
      !evts.some((e) => e.message.content[0].text === "oldest"),
      "the head of the file is never read",
    );
    assert.ok(bytes <= 256 * 1024, `read ${bytes} bytes of a ${readFileSync(path).length}-byte file`);
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
  }
});

test("result tails result.md when exited and activity when running", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root);

  // Running: activity lines come from events.jsonl.
  const running = meta({ id: "20261014-100000-01run", pid: DEAD_PID, started_at: "2026-10-14T10:00:00Z" });
  writeMeta(running);
  writeFileSync(
    join(stateDir(), running.id, "events.jsonl"),
    [
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first update" }] } }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "still working" }] } }),
    ].join("\n") + "\n",
  );
  const live = text(await exec(tools[2], { id: running.id }, ctx));
  assert.match(live, /#1 worker \(p\/m\) running · fixture/);
  assert.match(live, /still working/);

  // Exited: the last `lines` lines of result.md.
  const done = meta({ id: "20261014-100100-02done", started_at: "2026-10-14T10:01:00Z" });
  writeMeta(done);
  mark(done.id, { exit: exit("done") });
  writeFileSync(
    join(stateDir(), done.id, "result.md"),
    [1, 2, 3, 4, 5].map((n) => `line ${n}`).join("\n") + "\n",
  );
  const doneText = text(await exec(tools[2], { id: done.id, lines: 2 }, ctx));
  assert.match(doneText, /#2 worker \(p\/m\) done · fixture/);
  assert.equal(doneText.split("\n").slice(1).join("\n"), "line 4\nline 5".trim());

  // Default lines: 40.
  writeFileSync(join(stateDir(), done.id, "result.md"), [...Array(50).keys()].map((n) => `l${n}`).join("\n") + "\n");
  const defaultLines = text(await exec(tools[2], { id: done.id }, ctx));
  assert.equal(defaultLines.split("\n").length - 1, 40);

  await assert.rejects(exec(tools[2], { id: "no-such-agent" }, ctx), /unknown agent "no-such-agent"/);
});

test("stop reports an unknown agent and stops a running one as main", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root);
  await assert.rejects(exec(tools[1], { id: "no-such-agent" }, ctx), /unknown agent "no-such-agent"/);

  process.env.FAKE_SLEEP = "8000";
  const result = await exec(tools[0], { role: "worker", model: "p/m", task: "slow" }, ctx);
  const id = listAgents()[0].id;
  const dir = join(stateDir(), id);
  await waitFor("child to start", () => existsSync(join(dir, "events.jsonl")));
  const stopResult = await exec(tools[1], { id }, ctx);
  await waitFor("exit.json after stop", () => existsSync(join(dir, "exit.json")));
  const x = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
  assert.equal(x.how, "stopped");
  assert.equal(x.by, "main");
  assert.match(text(stopResult), new RegExp(`^Stopped ${id}\\. The wake message follows when it exits\\.$`));
  assert.match(text(result), /do not poll/);
});

test("bulk adoption and handoff scan once for full owner ordinals", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const old = meta({ id: "old", started_at: "2026-01-01T00:00:00Z" });
  const a = meta({ id: "a", owner_session: "other", handoff_from: "other" });
  const b = meta({ id: "b", owner_session: "other", handoff_from: "other" });
  for (const m of [old, a, b]) writeMeta(m);
  mark(old.id, { exit: exit("done"), delivered: true });
  const original = fs.readdirSync;
  let scans = 0;
  fs.readdirSync = ((...args: any[]) => { scans++; return (original as any)(...args); }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    const adopted = text(await exec(tools[3], { from: "other" }, stubCtx(root)));
    assert.match(adopted, /#2 worker/);
    assert.match(adopted, /#3 worker/);
    assert.equal(scans, 2);
    scans = 0;
    const handed = text(await exec(tools[4], {}, stubCtx(root)));
    assert.match(handed, /#2 worker/);
    assert.match(handed, /#3 worker/);
    assert.equal(scans, 1);
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
});

test("handoff marks running and undelivered agents only", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const running = meta({ id: "20261014-100000-03run", started_at: "2026-10-14T10:00:00Z" });
  const undelivered = meta({ id: "20261014-100100-04und", started_at: "2026-10-14T10:01:00Z" });
  const delivered = meta({ id: "20261014-100200-05del", started_at: "2026-10-14T10:02:00Z" });
  for (const m of [running, undelivered, delivered]) writeMeta(m);
  mark(undelivered.id, { exit: exit("done") });
  mark(delivered.id, { exit: exit("done"), delivered: true });

  const result = text(await exec(tools[4], {}, stubCtx(root)));
  assert.match(result, /subagent_adopt\(\{ from: "sess-main" \}\)/);
  assert.match(result, /#1 worker \(p\/m\) · fixture/);
  assert.equal(readMeta(running.id).handoff_from, "sess-main");
  assert.equal(readMeta(undelivered.id).handoff_from, "sess-main");
  assert.equal(readMeta(delivered.id).handoff_from, undefined);
});

test("handoff with no unfinished agents says so without the adopt call", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const result = text(await exec(tools[4], {}, stubCtx(root)));
  assert.match(result, /No agents to hand off/);
  assert.ok(!result.includes("subagent_adopt"), "nothing to hand off: no adopt call printed");
});

test("adopt by from re-owns the handed-off agents, and only those", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root); // this session is sess-main
  const handed = [
    meta({ id: "20261014-100000-06a", owner_session: "sess-old", owner_pid: DEAD_PID, handoff_from: "sess-old" }),
    meta({
      id: "20261014-100100-07b",
      owner_session: "sess-old",
      owner_pid: DEAD_PID,
      handoff_from: "sess-old",
      started_at: "2026-10-14T10:01:00Z",
    }),
  ];
  const otherHandoff = meta({ id: "20261014-100200-08c", owner_session: "sess-x", handoff_from: "sess-x" });
  const noHandoff = meta({ id: "20261014-100300-09d", owner_session: "sess-old" });
  for (const m of [...handed, otherHandoff, noHandoff]) writeMeta(m);
  mark(handed[1].id, { exit: exit("done") }); // exited but undelivered: still adoptable

  const result = text(await exec(tools[3], { from: "sess-old" }, ctx));
  for (const m of handed) {
    const after = readMeta(m.id);
    assert.equal(after.owner_session, "sess-main", `${m.id} re-owned`);
    assert.equal(after.owner_pid, process.pid);
    assert.ok(result.includes(m.id), `${m.id} listed in the result`);
  }
  assert.equal(readMeta(otherHandoff.id).owner_session, "sess-x");
  assert.equal(readMeta(noHandoff.id).owner_session, "sess-old");

  // Adopting a single id re-owns it even though another live session owns it.
  const lone = meta({ id: "20261014-100400-10e", owner_session: "sess-live", owner_pid: process.pid, started_at: "2026-10-14T10:04:00Z" });
  writeMeta(lone);
  const loneResult = text(await exec(tools[3], { id: lone.id }, ctx));
  const after = readMeta(lone.id);
  assert.equal(after.owner_session, "sess-main");
  assert.match(loneResult, /- #3 worker \(p\/m\) running · fixture/);

  await assert.rejects(exec(tools[3], { id: lone.id, from: "sess-old" }, ctx), /exactly one of id or from/);
  await assert.rejects(exec(tools[3], {}, ctx), /exactly one of id or from/);
  await assert.rejects(exec(tools[3], { id: "no-such-agent" }, ctx), /unknown agent "no-such-agent"/);
});

test("before_agent_start strips the acp_delegate tools", (t) => {
  clearSubagentEnv(t);
  const { pi, handlers, setActive, setActiveCalls } = stubPi();
  piSub(pi);
  const event = { systemPromptOptions: { sections: {} } };

  setActive(["read", "acp_delegate", "acp_delegate_wait", "acp_delegate_cancel", "edit"]);
  handlers.before_agent_start(event, stubCtx("/tmp"));
  assert.deepEqual(setActiveCalls, [["read", "edit"]]);

  // Nothing to strip: no setActiveTools call, the set is left alone.
  setActiveCalls.length = 0;
  handlers.before_agent_start(event, stubCtx("/tmp"));
  assert.deepEqual(setActiveCalls, []);
});

test("input without a streamingBehavior waits for a running wake turn", async (t) => {
  clearSubagentEnv(t);
  const { pi, handlers } = stubPi();
  piSub(pi);
  let idle = false;
  const streaming = stubCtx("/tmp", { isIdle: () => idle });
  let settled = false;
  const pending = Promise.resolve(
    handlers.input({ type: "input", text: "/watch-mrs 600", source: "interactive" }, streaming),
  ).then((result) => {
    settled = true;
    return result;
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(settled, false);
  idle = true;
  assert.equal(await pending, undefined);
});

test("input passes through immediately when idle, already has a streamingBehavior, or comes from an extension", async (t) => {
  clearSubagentEnv(t);
  const { pi, handlers } = stubPi();
  piSub(pi);
  const idle = stubCtx("/tmp", { isIdle: () => true });
  const streaming = stubCtx("/tmp", { isIdle: () => false });
  let resolved = false;
  const immediate = Promise.resolve(
    handlers.input({ type: "input", text: "/x", source: "interactive" }, idle),
  ).then((result) => {
    resolved = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(resolved, true);
  assert.equal(await immediate, undefined);
  assert.equal(
    await handlers.input({ type: "input", text: "/x", source: "interactive", streamingBehavior: "followUp" }, streaming),
    undefined,
  );
  assert.equal(await handlers.input({ type: "input", text: "/x", source: "extension" }, streaming), undefined);
});

test("watcher footer callback reuses the sweep scan; standalone refresh scans", (t) => {
  const root = sandbox(t);
  const { pi, handlers, commands } = stubPi();
  piSub(pi);
  writeMeta(meta({ id: "live", pid: process.pid, owner_pid: process.pid, max_minutes: 0 }));
  const original = fs.readdirSync;
  let scans = 0;
  const atStatus: number[] = [];
  fs.readdirSync = ((...args: any[]) => { scans++; return (original as any)(...args); }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    const ctx = stubCtx(root, { hasUI: true, ui: { setStatus: () => atStatus.push(scans), notify: () => {} } });
    handlers.session_start({}, ctx);
    assert.equal(atStatus[0], 3); // prune, recovery and sweep, no footer scan
    const before = scans;
    commands.agents.handler("adopt missing", ctx);
    assert.equal(scans - before, 2); // adoption search and standalone footer
  } finally {
    handlers.session_shutdown({});
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
});

test("session_start delivers pending runs and lists orphans", async (t) => {
  const root = sandbox(t);
  const { pi, handlers, sent } = stubPi();
  piSub(pi);

  const pending = meta({ id: "20261014-100000-11p", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const orphan = meta({
    id: "20261014-100100-12o",
    owner_session: "sess-gone",
    owner_pid: DEAD_PID,
    label: "foundling",
  });
  writeMeta(orphan);

  try {
    handlers.session_start({}, stubCtx(root));
    assert.ok(sent.length >= 2, `at least wake + orphan, got ${sent.length}`);
    assert.match(sent[0].message.content, /\[pi-sub\] #1 worker \(p\/m\) done .* · fixture/);
    assert.equal(sent[0].message.customType, "pi-sub");
    assert.equal(sent[0].message.display, true);
    assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
    const details = parseWakeDetails(sent[0].message.details);
    assert.ok(details);
    assert.deepEqual(details!.blocks.map((b) => [b.id, b.ended_at, b.start, b.end]), [
      [pending.id, exit("done").ended_at, 0, sent[0].message.content.length],
    ]);
    // Enqueue is not delivery; the wake stays pending until the branch has it.
    assert.ok(!isDelivered(pending.id));
    const orphanMsg = sent[sent.length - 1].message.content;
    assert.match(orphanMsg, /orphaned agent/);
    assert.ok(orphanMsg.includes(orphan.id));
    assert.match(orphanMsg, /subagent_adopt/);
    assert.equal(sent[sent.length - 1].message.details, undefined);
    // The pending run is delivered exactly once, not again by the watcher.
    const wakes = sent.filter((s) => /done in/.test(s.message.content));
    assert.equal(wakes.length, 1);
  } finally {
    handlers.session_shutdown({});
  }
});

const persistedMessage = (sent: { message: any }) => ({
  type: "custom_message",
  customType: sent.message.customType,
  content: sent.message.content,
  details: sent.message.details,
});

function sessionCtx(root: string, session: string, branch: unknown[], extra: Record<string, unknown> = {}) {
  return stubCtx(root, {
    sessionManager: {
      getSessionId: () => session,
      getBranch: () => branch,
      getSessionFile: () => undefined,
    },
    ...extra,
  });
}

test("wake is confirmed only by the authoritative branch at settlement, not enqueue or abort", (t) => {
  const root = sandbox(t);
  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  assert.equal(handlers.turn_end, undefined, "no per-turn boundary handler");
  const pending = meta({ id: "20261014-100000-21w", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const branch: unknown[] = [];
  const ctx = sessionCtx(root, "sess-main", branch);
  try {
    handlers.session_start({}, ctx);
    assert.equal(sent.length, 1);
    assert.ok(!isDelivered(pending.id));
    // Settlement without the persisted custom_message does not ack.
    handlers.agent_settled({ aborted: true }, ctx);
    assert.ok(!isDelivered(pending.id));
    // Reconciliation runs before abort handling, so persistence on the current branch acks.
    branch.push(persistedMessage(sent[0]));
    handlers.agent_settled({ aborted: true }, ctx);
    assert.ok(isDelivered(pending.id));
  } finally {
    handlers.session_shutdown({});
  }
});

test("startup reconciliation acks an unmarked persisted wake once without resending", (t) => {
  const root = sandbox(t);
  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  const pending = meta({ id: "20261014-100000-22p", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const content = "persisted wake body";
  const branch = [{
    type: "custom_message",
    customType: "pi-sub",
    content,
    details: { version: 1, blocks: [{ id: pending.id, ended_at: exit("done").ended_at, start: 0, end: content.length }] },
  }];
  const ctx = sessionCtx(root, "sess-main", branch);
  try {
    handlers.session_start({}, ctx);
    assert.equal(sent.length, 0);
    assert.ok(isDelivered(pending.id));
  } finally {
    handlers.session_shutdown({});
  }
});

test("queued but not persisted wakes survive abort until normal settlement or restart", async (t) => {
  const root = sandbox(t);
  const pending = meta({ id: "20261014-100000-23q", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const branch: unknown[] = [];
  const ctx = sessionCtx(root, "sess-main", branch, { hasPendingMessages: () => false });

  const first = stubPi();
  piSub(first.pi);
  try {
    first.handlers.session_start({}, ctx);
    assert.equal(first.sent.length, 1);
    assert.ok(!isDelivered(pending.id));
    // A second start in the same process (recovery) keeps the wake in flight.
    first.handlers.session_start({ reason: "reload" }, ctx);
    assert.equal(first.sent.filter((s) => /done in/.test(s.message.content)).length, 1);
  } finally {
    first.handlers.session_shutdown({});
  }
  assert.ok(!isDelivered(pending.id));

  // Restart: fresh extension state resends the still-unpersisted wake.
  const second = stubPi();
  piSub(second.pi);
  const wakes = () => second.sent.filter((s) => /done in/.test(s.message.content)).length;
  try {
    second.handlers.session_start({}, ctx);
    assert.equal(wakes(), 1);
    // An abort can leave the custom follow-up queued even though
    // hasPendingMessages() is false; retain it instead of resending a duplicate.
    second.handlers.agent_settled({ aborted: true }, ctx);
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(wakes(), 1);
    // The next normal settlement with no pending messages releases it for recovery.
    second.handlers.agent_settled({ aborted: false }, ctx);
    await waitFor("watch sweep resends after normal settlement", () => wakes() === 2);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(wakes(), 2);
    // Persist the latest wake and reconcile first even on an abort settlement.
    branch.push(persistedMessage(second.sent[second.sent.length - 1]));
    second.handlers.agent_settled({ aborted: true }, ctx);
    assert.ok(isDelivered(pending.id));
  } finally {
    second.handlers.session_shutdown({});
  }
});

test("stale-owner and session-switch wake entries do not ack or suppress the new owner", (t) => {
  const root = sandbox(t);
  const pending = meta({ id: "20261014-100000-24s", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const content = "old session wake";
  const staleEntry = {
    type: "custom_message",
    customType: "pi-sub",
    content,
    details: { version: 1, blocks: [{ id: pending.id, ended_at: exit("done").ended_at, start: 0, end: content.length }] },
  };

  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  try {
    // Old session: the agent is owned elsewhere, so its old branch entry is ignored.
    const oldBranch = [staleEntry];
    handlers.session_start({}, sessionCtx(root, "sess-other", oldBranch));
    assert.equal(sent.filter((s) => /done in/.test(s.message.content)).length, 0);
    assert.ok(!isDelivered(pending.id));
    // Switch to the real owner: the stale entry is on another branch and does not ack,
    // while a fresh wake is sent for the new owner.
    const newBranch: unknown[] = [];
    const ctx = sessionCtx(root, "sess-main", newBranch);
    handlers.session_start({ reason: "new" }, ctx);
    assert.equal(sent.filter((s) => /done in/.test(s.message.content)).length, 1);
    assert.ok(!isDelivered(pending.id));
    newBranch.push(persistedMessage(sent[sent.length - 1]));
    handlers.agent_settled({ aborted: true }, ctx);
    assert.ok(isDelivered(pending.id));
  } finally {
    handlers.session_shutdown({});
  }
});

test("getBranch is only read when there is a pending wake", (t) => {
  const root = sandbox(t);
  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  let branches = 0;
  const ctx = stubCtx(root, {
    sessionManager: {
      getSessionId: () => "sess-main",
      getBranch: () => {
        branches++;
        return [];
      },
    },
  });
  try {
    handlers.session_start({}, ctx);
    handlers.agent_settled({}, ctx);
    assert.equal(sent.length, 0);
    assert.equal(branches, 0);
    const pending = meta({ id: "20261014-100000-25g", started_at: "2026-10-14T10:00:00Z" });
    writeMeta(pending);
    mark(pending.id, { exit: exit("done") });
    handlers.session_start({}, ctx);
    assert.equal(sent.length, 1);
    assert.equal(branches, 1);
  } finally {
    handlers.session_shutdown({});
  }
});

test("failed idle-start wake retries with bounded exponential backoff", (t) => {
  const root = sandbox(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = meta({ id: "20261014-100000-26i", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const ctx = sessionCtx(root, "sess-main", [], { isIdle: () => true, hasPendingMessages: () => false });
  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  const wakes = () => sent.filter((s) => /done in/.test(s.message.content)).length;
  try {
    handlers.session_start({}, ctx);
    assert.equal(wakes(), 1);
    let expected = 1;
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      t.mock.timers.tick(delay - 1);
      assert.equal(wakes(), expected, `waiting ${delay}ms`);
      t.mock.timers.tick(1);
      expected++;
      assert.equal(wakes(), expected, `retry after ${delay}ms`);
    }
    assert.equal(wakes(), 6);
    t.mock.timers.tick(29999);
    assert.equal(wakes(), 6);
    t.mock.timers.tick(1);
    assert.equal(wakes(), 6, "retry budget is bounded");
    t.mock.timers.tick(1_000_000);
    assert.equal(wakes(), 6, "no replay storm after the bound");
    assert.ok(!isDelivered(pending.id));
  } finally {
    handlers.session_shutdown({});
  }
});

test("failed idle-start recovery guards active sends, agent starts, and session switches", (t) => {
  const root = sandbox(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = meta({ id: "20261014-100000-27a", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  let idle = true;
  const ctx = sessionCtx(root, "sess-main", [], { isIdle: () => idle, hasPendingMessages: () => false });
  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  const wakes = () => sent.filter((s) => /done in/.test(s.message.content)).length;
  try {
    handlers.session_start({}, ctx);
    assert.equal(wakes(), 1);
    idle = false;
    t.mock.timers.tick(1000);
    assert.equal(wakes(), 1, "active or starting run is never timed out");
    idle = true;
    t.mock.timers.tick(999);
    assert.equal(wakes(), 1);
    t.mock.timers.tick(1);
    assert.equal(wakes(), 2, "idle failure is released after the backoff");
    handlers.agent_start({}, ctx);
    t.mock.timers.tick(1_000_000);
    assert.equal(wakes(), 2, "agent_start guards the send and clears recovery");

    handlers.agent_settled({ aborted: false }, ctx);
    const third = meta({ id: "20261014-100000-28b", started_at: "2026-10-14T10:01:00Z" });
    writeMeta(third);
    mark(third.id, { exit: exit("done") });
    handlers.session_start({ reason: "new" }, sessionCtx(root, "sess-other", []));
    assert.equal(wakes(), 2, "switching sessions does not send this session's wake");
    t.mock.timers.tick(1_000_000);
    assert.equal(wakes(), 2);
  } finally {
    handlers.session_shutdown({});
  }
});

test("idle-start recovery reconciles a persisted wake before retrying", (t) => {
  const root = sandbox(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = meta({ id: "20261014-100000-29p", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });
  const branch: unknown[] = [];
  const ctx = sessionCtx(root, "sess-main", branch, { isIdle: () => true, hasPendingMessages: () => false });
  const { pi, handlers, sent } = stubPi();
  piSub(pi);
  try {
    handlers.session_start({}, ctx);
    assert.equal(sent.length, 1);
    branch.push(persistedMessage(sent[0]));
    t.mock.timers.tick(1000);
    assert.equal(sent.length, 1, "persisted wake is acknowledged, not replayed");
    assert.ok(isDelivered(pending.id));
  } finally {
    handlers.session_shutdown({});
  }
});

test("owner sampler: private local days, bounded retention, transient lag and session cleanup", async (t) => {
  const root = sandbox(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const dir = join(root, ".local/state/pi-perf");
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const name of ["2026-03-01", "2026-03-02", "2026-02-30", "notes", "2026-03-16"]) {
    writeFileSync(join(dir, `${name}.jsonl`), "", { mode: 0o644 });
  }
  fs.symlinkSync("notes.jsonl", join(dir, "2025-01-01.jsonl"));
  let now = new Date(2026, 2, 16, 23, 59, 50).getTime();
  t.mock.method(Date, "now", () => now);
  const intervals = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  const memory = t.mock.method(process, "memoryUsage", () => ({ rss: 123, heapUsed: 42, other: "excluded" }));
  const { pi, handlers } = stubPi();
  piSub(pi);
  const samples = () => intervals.mock.calls.filter(c => c.arguments[1] === 30_000);
  assert.equal(samples().length, 0);
  try {
    handlers.session_start({}, stubCtx(root));
    assert.equal(samples().length, 1);
    const first = samples()[0];
    assert.equal(first.result.hasRef(), false);
    await new Promise(r => setTimeout(r, 150));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(memory.mock.callCount(), 0);
    await first.arguments[0]();
    const file = join(dir, "2026-03-16.jsonl");
    const row = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(row.lagMs >= 75, `missed transient stall: ${row.lagMs}`);
    assert.deepEqual(row, { v: 1, ts: now, session: "sess-main", rss: 123, heapUsed: 42, lagMs: row.lagMs, activeChildren: 0 });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["2025-01-01.jsonl", "2026-02-30.jsonl", "2026-03-02.jsonl", "2026-03-16.jsonl", "notes.jsonl"]);
    handlers.session_start({ reason: "resume" }, stubCtx(root, { sessionManager: { getSessionId: () => "second" } }));
    assert.ok(cleared.mock.calls.some(c => c.arguments[0] === first.result));
    now += 30_000;
    const second = samples()[1];
    await second.arguments[0]();
    const next = JSON.parse(readFileSync(join(dir, "2026-03-17.jsonl"), "utf8"));
    assert.equal(next.session, "second");
    assert.equal(next.lagMs, null);
    assert.equal(existsSync(join(dir, "2026-03-02.jsonl")), false);
    assert.equal(memory.mock.callCount(), 2);
    now += 86_400_000;
    fs.symlinkSync("notes.jsonl", join(dir, "2026-03-18.jsonl"));
    await second.arguments[0]();
    assert.equal(readFileSync(join(dir, "notes.jsonl"), "utf8"), "");
    handlers.session_shutdown({ reason: "reload" });
    assert.ok(cleared.mock.calls.some(c => c.arguments[0] === second.result));
  } finally {
    handlers.session_shutdown({});
  }
});

test("session_start prunes finished runs past piSub.retentionDays", (t) => {
  const root = sandbox(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piSub: { retentionDays: 1 } }));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  });

  const old = meta({ id: "20261001-100000-20a", owner_pid: DEAD_PID });
  const fresh = meta({ id: "20261014-100000-20b", owner_pid: DEAD_PID });
  for (const m of [old, fresh]) writeMeta(m);
  mark(old.id, { exit: exit("done"), delivered: true });
  mark(fresh.id, { exit: exit("done"), delivered: true });
  // The folder's mtime is the delivery time; ten days back is past one day.
  const tenDaysAgo = (Date.now() - 10 * 86_400_000) / 1000;
  fs.utimesSync(join(stateDir(), old.id), tenDaysAgo, tenDaysAgo);

  const { pi, handlers } = stubPi();
  piSub(pi);
  try {
    handlers.session_start({}, stubCtx(root));
    assert.equal(existsSync(join(stateDir(), old.id)), false, "old finished run pruned");
    assert.equal(existsSync(join(stateDir(), fresh.id)), true, "fresh run kept");
  } finally {
    handlers.session_shutdown({});
  }
});

test("session_start is idempotent: a second start never leaks the first watcher", async (t) => {
  const root = sandbox(t);
  const { pi, handlers, sent } = stubPi();
  piSub(pi);

  const pending = meta({ id: "20261014-100000-13p", started_at: "2026-10-14T10:00:00Z" });
  writeMeta(pending);
  mark(pending.id, { exit: exit("done") });

  try {
    handlers.session_start({}, stubCtx(root));
    handlers.session_start({}, stubCtx(root));
    // Still exactly one wake for one finished run: the first watcher was
    // stopped and cleared, not orphaned alongside the second.
    const wakes = sent.filter((s) => /done in/.test(s.message.content));
    assert.equal(wakes.length, 1);
  } finally {
    handlers.session_shutdown({});
  }
});

test("session_shutdown stops the watcher and leaves children running", async (t) => {
  const root = sandbox(t);
  const { pi, tools, handlers, sent } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root);

  // A real, still-running child of this session.
  process.env.FAKE_SLEEP = "8000";
  await exec(tools[0], { role: "worker", model: "p/m", task: "slow" }, ctx);
  const m = listAgents()[0];
  const dir = join(stateDir(), m.id);
  await waitFor("child to start", () => existsSync(join(dir, "events.jsonl")));

  try {
    handlers.session_start({}, ctx);
    handlers.session_shutdown({});
    assert.equal(sent.length, 0, "a healthy running agent sends nothing");
    // The wrapper was not signalled and no stop request was written.
    assert.ok(!existsSync(join(dir, "stop-request.json")));
    try {
      process.kill(m.pid, 0);
    } catch {
      assert.fail("session_shutdown must not stop the child");
    }
  } finally {
    // Clean up the detached child we started for this test.
    try {
      process.kill(-m.pgid, "SIGKILL");
    } catch {
      // already gone
    }
    await waitFor("wrapper to exit", () => {
      try {
        process.kill(m.pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }
});

const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s };

/** Stub UI ctx recording setStatus/notify and the component custom() was given. */
function uiCtx(root: string) {
  const status: (string | undefined)[] = [];
  const notes: string[] = [];
  const shown: any[] = [];
  const ctx = stubCtx(root, {
    hasUI: true,
    ui: {
      setStatus: (_k: string, v: string | undefined) => status.push(v),
      notify: (m: string) => notes.push(m),
      custom: async (factory: any, options: any) => {
        let closed = false;
        const c = factory({ requestRender() {}, terminal: { rows: 30 } }, theme, {}, () => (closed = true));
        shown.push({ c, options, closed: () => closed });
        c.handleInput("q");
        return undefined;
      },
    },
  });
  return { ctx, status, notes, shown };
}

test("subagent_result full, ack and complete details only for a complete successful result", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const ctx = stubCtx(root);
  const done = meta({ id: "20261014-100000-41done", pid: DEAD_PID, started_at: "2026-10-14T10:00:00Z" });
  writeMeta(done);
  mark(done.id, { exit: exit("done") });
  writeFileSync(join(stateDir(), done.id, "result.md"), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");

  const tail = await exec(tools[2], { id: done.id }, ctx);
  assert.match(text(tail), /line 50/);
  assert.doesNotMatch(text(tail), /line 1\n/);
  assert.equal(tail.details.complete, false, "a truncated tail is not a full receipt");
  assert.equal(tail.details.terminal, true);
  assert.equal(tail.details.status, "done");

  const enough = await exec(tools[2], { id: done.id, lines: 100 }, ctx);
  assert.equal(enough.details.complete, true);
  assert.match(text(enough), /line 1\n/);

  const full = await exec(tools[2], { id: done.id, full: true }, ctx);
  assert.equal(full.details.complete, true);
  assert.match(text(full), /line 1\n/);
  assert.match(text(full), /line 50/);

  const ack = await exec(tools[2], { id: done.id, acknowledge: true }, ctx);
  assert.equal(ack.details.acknowledged, false, "no branch receipt means no acknowledgement");
  assert.equal(ack.details.complete, false);
  assert.match(text(ack), /done; not acknowledged/);
  assert.match(text(ack), /full: true/);
  assert.doesNotMatch(text(ack), /line 1/);

  const failed = meta({ id: "20261014-100000-42fail", pid: DEAD_PID, started_at: "2026-10-14T10:01:00Z" });
  writeMeta(failed);
  mark(failed.id, { exit: { ...exit("failed"), code: 1, reason: "error" } });
  writeFileSync(join(stateDir(), failed.id, "result.md"), "partial report\n");
  const failedFull = await exec(tools[2], { id: failed.id, full: true }, ctx);
  assert.equal(failedFull.details.status, "failed");
  assert.equal(failedFull.details.complete, false);
  const failedAck = await exec(tools[2], { id: failed.id, acknowledge: true }, ctx);
  assert.equal(failedAck.details.acknowledged, false);
  assert.equal(failedAck.details.complete, false);
  assert.match(text(failedAck), /failed; not acknowledged/);
  assert.match(text(failedAck), /full: true/);

  const live = meta({ id: "20261014-100000-43live", pid: DEAD_PID, started_at: "2026-10-14T10:02:00Z" });
  writeMeta(live);
  writeFileSync(join(stateDir(), live.id, "events.jsonl"),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "still working" }] } }) + "\n");
  const running = await exec(tools[2], { id: live.id }, ctx);
  assert.equal(running.details.terminal, false);
  assert.equal(running.details.status, "running");
  assert.equal(running.details.complete, false);
  assert.match(text(running), /still working/);
  const runningFull = await exec(tools[2], { id: live.id, full: true }, ctx);
  assert.equal(runningFull.details.terminal, false);
  assert.equal(runningFull.details.complete, false);
});

test("subagent_result acknowledge requires a canonical unredacted full-result v2 receipt on the owner branch", async (t) => {
  const root = sandbox(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  let second = 0;
  const add = (id: string, result: string, over: Partial<Meta> = {}) => {
    const m = meta({
      id, pid: DEAD_PID, label: id, started_at: `2026-10-14T10:0${second++}:00Z`, ...over,
    });
    writeMeta(m);
    mark(m.id, { exit: exit("done") });
    writeFileSync(join(stateDir(), m.id, "result.md"), result);
    return m;
  };
  const wakeEntry = (blocks: { m: Meta; ordinal: number }[]) => {
    const wake = wakeMessage(blocks.map(({ m, ordinal }) => ({ m, x: readExit(m.id)!, ordinal })));
    return { type: "custom_message", customType: WAKE_CUSTOM_TYPE, content: wake.text, details: wake.details };
  };
  const branchCtx = (branch: unknown[], session = "sess-main") => sessionCtx(root, session, branch);

  const full = add("20261014-100000-51ok", "the complete report\n");
  const entry = wakeEntry([{ m: full, ordinal: ordinalOf("sess-main", full.id) }]);

  const absent = await exec(tools[2], { id: full.id, acknowledge: true }, branchCtx([]));
  assert.equal(absent.details.acknowledged, false);
  assert.equal(absent.details.complete, false);
  assert.match(text(absent), /not acknowledged/);
  assert.match(text(absent), /full: true/);

  const redactedEntry = {
    ...entry,
    details: { version: 2, blocks: [{ id: full.id, ended_at: readExit(full.id)!.ended_at, redacted: true, start: 0, end: entry.content.length }] },
  };
  const redacted = await exec(tools[2], { id: full.id, acknowledge: true }, branchCtx([redactedEntry]));
  assert.equal(redacted.details.acknowledged, false);
  assert.equal(redacted.details.complete, false);
  assert.match(text(redacted), /full: true/);

  const lines = add("20261014-100000-52ln", Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  const linesEntry = wakeEntry([{ m: lines, ordinal: ordinalOf("sess-main", lines.id) }]);
  const lineClipped = await exec(tools[2], { id: lines.id, acknowledge: true }, branchCtx([linesEntry]));
  assert.equal(lineClipped.details.acknowledged, false, "a line-clipped wake cannot prove the full result");
  assert.equal(lineClipped.details.complete, false);
  assert.match(text(lineClipped), /full: true/);

  const chars = add("20261014-100000-53ch", "x".repeat(3000));
  const charsEntry = wakeEntry([{ m: chars, ordinal: ordinalOf("sess-main", chars.id) }]);
  const charClipped = await exec(tools[2], { id: chars.id, acknowledge: true }, branchCtx([charsEntry]));
  assert.equal(charClipped.details.acknowledged, false, "a char-clipped wake cannot prove the full result");
  assert.equal(charClipped.details.complete, false);
  assert.match(text(charClipped), /full: true/);

  const wrongBranch = await exec(tools[2], { id: full.id, acknowledge: true }, branchCtx([entry], "sess-other"));
  assert.equal(wrongBranch.details.acknowledged, false, "another session shares no owner-branch proof");
  assert.equal(wrongBranch.details.complete, false);
  assert.match(text(wrongBranch), /full: true/);

  const batchA = add("20261014-100000-54ba", "batch A complete\n");
  const batchB = add("20261014-100000-55bb", "batch B complete\n");
  const mixed = wakeEntry([
    { m: batchA, ordinal: ordinalOf("sess-main", batchA.id) },
    { m: batchB, ordinal: ordinalOf("sess-main", batchB.id) },
  ]);
  const ackA = await exec(tools[2], { id: batchA.id, acknowledge: true }, branchCtx([mixed]));
  assert.equal(ackA.details.acknowledged, true);
  assert.equal(ackA.details.complete, true);
  assert.match(text(ackA), /acknowledged; full result already received/);
  assert.doesNotMatch(text(ackA), /batch A complete/);
  const ackB = await exec(tools[2], { id: batchB.id, acknowledge: true }, branchCtx([mixed]));
  assert.equal(ackB.details.acknowledged, true);
  assert.equal(ackB.details.complete, true);

  const staleTail = "\n\n[pi-sub] stale or unmatched completion; reconcile IDs, do not apply or relaunch.";
  const mixedRedacted = {
    type: "custom_message",
    customType: WAKE_CUSTOM_TYPE,
    content: entry.content + staleTail,
    details: { version: 2, blocks: [
      entry.details!.blocks[0],
      { id: "stale", ended_at: "2026-10-14T10:30:00Z", redacted: true, start: entry.content.length, end: entry.content.length + staleTail.length },
    ] },
  };
  const ackMixed = await exec(tools[2], { id: full.id, acknowledge: true }, branchCtx([mixedRedacted]));
  assert.equal(ackMixed.details.acknowledged, true, "an unredacted current block remains valid in a redacted mixed batch");
  assert.equal(ackMixed.details.complete, true);
});

test("subagent_result acknowledge reuses the header ordinal with one agent listing", async (t) => {
  const root = sandbox(t);
  clearSubagentEnv(t);
  const { pi, tools } = stubPi();
  piSub(pi);
  const m = meta({ id: "20261014-100000-56one", pid: DEAD_PID, label: "one" });
  writeMeta(m);
  mark(m.id, { exit: exit("done") });
  writeFileSync(join(stateDir(), m.id, "result.md"), "complete result\n");
  const wake = wakeMessage([{ m, x: readExit(m.id)!, ordinal: 1 }]);
  const ctx = sessionCtx(root, "sess-main", [
    { type: "custom_message", customType: WAKE_CUSTOM_TYPE, content: wake.text, details: wake.details },
  ]);
  const original = fs.readdirSync;
  let scans = 0;
  fs.readdirSync = ((...args: any[]) => {
    scans++;
    return (original as any)(...args);
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    const ack = await exec(tools[2], { id: m.id, acknowledge: true }, ctx);
    assert.equal(ack.details.acknowledged, true);
    assert.equal(scans, 1, "header ordinal and receipt check share one owning-agent listing");
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
});

test("registers ctrl+space and /agents", (t) => {
  clearSubagentEnv(t);
  const { pi, shortcuts, commands } = stubPi();
  piSub(pi);
  assert.equal(typeof shortcuts["ctrl+space"]?.handler, "function");
  assert.equal(typeof commands.agents?.handler, "function");
});

test("session_start sets the footer from this session's agents", (t) => {
  const root = sandbox(t);
  const { pi, handlers } = stubPi();
  piSub(pi);
  writeMeta(meta({ id: "20261014-100000-30f", pid: DEAD_PID }));
  mark("20261014-100000-30f", { exit: { ...exit("done"), ended_at: new Date().toISOString() } });
  const { ctx, status } = uiCtx(root);
  try {
    handlers.session_start({}, ctx);
    assert.match(status[status.length - 1] ?? "", /^agents ✓1$/);
  } finally {
    handlers.session_shutdown({});
  }
});

test("the shortcut opens a centred overlay that q closes", async (t) => {
  const root = sandbox(t);
  const { pi, handlers, shortcuts } = stubPi();
  piSub(pi);
  const { ctx, shown } = uiCtx(root);
  try {
    handlers.session_start({}, ctx);
    await shortcuts["ctrl+space"].handler(ctx);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].options.overlay, true);
    assert.equal(shown[0].options.overlayOptions.anchor, "center");
    assert.ok(shown[0].closed());
    assert.match(shown[0].c.render(100)[0].replace(/\x1b\[[0-9;]*m/g, ""), /Subagents · session sess-mai/);
  } finally {
    handlers.session_shutdown({});
  }
});

test("/agents adopt moves a handed-off session's agents here", async (t) => {
  const root = sandbox(t);
  const { pi, handlers, commands } = stubPi();
  piSub(pi);
  writeMeta(meta({ id: "20261014-100000-31h", owner_session: "sess-old", handoff_from: "sess-old" }));
  const { ctx, notes } = uiCtx(root);
  try {
    handlers.session_start({}, ctx);
    await commands.agents.handler("adopt sess-old", ctx);
    assert.match(notes.join("\n"), /Adopted 1 agent/);
    assert.equal(readMeta("20261014-100000-31h").owner_session, "sess-main");
    await commands.agents.handler("nope-id", ctx);
    assert.match(notes.join("\n"), /no agent nope-id/);
  } finally {
    handlers.session_shutdown({});
  }
});

test("resolvePath expands ~ and resolves the rest against the base", () => {
  assert.equal(resolvePath("/base", "~/wiki"), join(homedir(), "wiki"));
  assert.equal(resolvePath("/base", "~"), homedir());
  assert.equal(resolvePath("/base", "sub"), "/base/sub");
  assert.equal(resolvePath("/base", "/abs"), "/abs");
});

test("a second shortcut press while open closes the overlay instead of opening another", async (t) => {
  const root = sandbox(t);
  const { pi, handlers, shortcuts } = stubPi();
  piSub(pi);
  const { ctx, shown } = uiCtx(root);
  let release!: () => void;
  let dones = 0;
  ctx.ui.custom = async (factory: any, options: any) => {
    const c = factory({ requestRender() {}, terminal: { rows: 30 } }, theme, {}, () => {
      dones++;
      release();
    });
    shown.push({ c, options });
    await new Promise<void>((r) => (release = r));
  };
  try {
    handlers.session_start({}, ctx);
    const first = shortcuts["ctrl+space"].handler(ctx);
    await shortcuts["ctrl+space"].handler(ctx);
    await first;
    assert.equal(shown.length, 1);
    assert.equal(dones, 1);
    assert.equal(shown[0].c.timer, undefined);
    const again = shortcuts["ctrl+space"].handler(ctx);
    assert.equal(shown.length, 2);
    shown[1].c.handleInput("\x00");
    await again;
    assert.equal(dones, 2);
  } finally {
    handlers.session_shutdown({});
  }
});

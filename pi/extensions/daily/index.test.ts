import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import daily, {
  directionsSection,
  fitSections,
  guardVerdict,
  newlyNeedsYou,
  runStateSection,
  systemMapSection,
  thinkingForWake,
} from "./index.ts";

const DAY = "2026-01-01";

const PLAN = [
  "# Thu Jan  1 09:00:00 +02 2026",
  "",
  "## Work",
  "",
  "<!-- start-day:start -->",
  "#### Plan",
  "",
  "**Today**",
  "- [ ] ecfx-1001 fix the export",
  "- [/] ecfx-1002 address review on backend !870",
  "<!-- start-day:end -->",
  "",
  "## Notes",
  "",
  "- my own line, never touched",
  "",
].join("\n");

const RUN_STATE = `# run-day ${DAY}
max_agents: 3
- ecfx-1001 | class=auto | agent=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main
notes:
  ecfx: export order settled
`;

function sandbox(opts: { runState?: boolean; owner?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "daily-ext-"));
  const diary = join(root, "wiki", "diary", `${DAY}.md`);
  const stateDir = join(root, "state", "run-day");
  mkdirSync(join(root, "wiki", "diary"), { recursive: true });
  mkdirSync(join(stateDir, "inbox"), { recursive: true });
  writeFileSync(diary, PLAN);
  if (opts.runState !== false) writeFileSync(join(stateDir, `${DAY}.md`), RUN_STATE);
  if (opts.owner) writeFileSync(join(stateDir, `${DAY}.owner`), `${opts.owner}\n`);
  process.env.RUN_DAY_STATE_DIR = stateDir;
  process.env.WIKI_DIR = join(root, "wiki");
  process.env.RUN_DAY_DATE = DAY;
  process.env.FRICTION_DIR = join(root, "friction"); // a real friction must never write into the user's log from a test
  return { root, diary, stateDir, runState: join(stateDir, `${DAY}.md`) };
}

function cleanup(root: string) {
  rmSync(root, { recursive: true, force: true });
  delete process.env.RUN_DAY_STATE_DIR;
  delete process.env.WIKI_DIR;
  delete process.env.RUN_DAY_DATE;
  delete process.env.FRICTION_DIR;
}

function tick(diary: string, oldText: string, newText: string, active = true) {
  return guardVerdict("edit", { path: diary, edits: [{ oldText, newText }] }, DAY, active);
}

test("new-format day: a tick needs a done entry in the agent file", () => {
  const { root, diary } = sandbox();
  const agent = join(root, "wiki", "diary", ".agent", `${DAY}.md`);
  mkdirSync(join(root, "wiki", "diary", ".agent"), { recursive: true });
  writeFileSync(agent, `# agent notes ${DAY}\n## ecfx-1001\n- 09:12 progress: working\n`);
  const refused = tick(diary, "- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export");
  assert.ok(refused);
  assert.match(refused, /day-agent note/);
  writeFileSync(agent, `# agent notes ${DAY}\n## ecfx-1001\n- 11:40 done: merged abc1234\n`);
  assert.equal(tick(diary, "- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export"), undefined);
  writeFileSync(agent, "");
  assert.ok(tick(diary, "- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export"));
  cleanup(root);
});

test("refuses a newly ticked [x] with no evidence", () => {
  const { root, diary } = sandbox();
  const verdict = tick(diary, "- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export");
  assert.ok(verdict);
  assert.match(verdict, /refusing to tick \[X\] without evidence/);
  assert.match(verdict, /ecfx-1001 fix the export/);
  cleanup(root);
});

test("accepts the same tick with an MR link, and with a note", () => {
  const { root, diary } = sandbox();
  assert.equal(
    tick(
      diary,
      "- [ ] ecfx-1001 fix the export",
      "- [x] ecfx-1001 fix the export · MR dashboard!2250  [↗][dashboard!2250]",
    ),
    undefined,
  );
  assert.equal(
    tick(diary, "- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export · note: user confirmed"),
    undefined,
  );
  cleanup(root);
});

test("leaves an already ticked line and an in-progress change alone", () => {
  const { root, diary } = sandbox();
  assert.equal(tick(diary, "- [/] ecfx-1002", "- [x] ecfx-1002 · merged"), undefined);
  assert.equal(tick(diary, "- [ ] ecfx-1001 fix the export", "- [/] ecfx-1001 fix the export"), undefined);
  cleanup(root);
});

test("applies every edit of a multi-edit call before judging", () => {
  const { root, diary } = sandbox();
  const verdict = guardVerdict(
    "edit",
    {
      path: diary,
      edits: [
        { oldText: "- [ ] ecfx-1001 fix the export", newText: "- [x] ecfx-1001 fix the export · merged" },
        { oldText: "- [/] ecfx-1002", newText: "- [x] ecfx-1002" },
      ],
    },
    DAY,
    true,
  );
  assert.ok(verdict);
  assert.match(verdict, /ecfx-1002/);
  assert.doesNotMatch(verdict, /ecfx-1001/);
  cleanup(root);
});

test("passes through what is not its business", () => {
  const { root, diary } = sandbox();
  // oldText that does not match: the edit tool's own failure, not a tick.
  assert.equal(tick(diary, "- [ ] nope", "- [x] nope"), undefined);
  // another file, another tool, and no active run.
  assert.equal(tick(join(root, "wiki", "index.md"), "- [ ] a", "- [x] a"), undefined);
  assert.equal(guardVerdict("bash", { command: "rm -rf /" }, DAY, true), undefined);
  assert.equal(tick(diary, "- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export", false), undefined);
  cleanup(root);
});

test("judges a whole-file write too", () => {
  const { root, diary } = sandbox();
  const bad = PLAN.replace("- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export");
  assert.ok(guardVerdict("write", { path: diary, content: bad }, DAY, true));
  cleanup(root);
});

test("injects the run state on every request, and stays silent with no run", () => {
  const { root, runState, stateDir } = sandbox();
  const section = runStateSection();
  assert.ok(section);
  assert.match(section, /A \/run-day session is active for 2026-01-01/);
  assert.match(section, /~\/\.pi\/agent\/prompts\/run-day\.md/);
  assert.match(section, /## Diary plan block/);
  assert.match(section, /#### Plan/);
  assert.match(section, /ecfx-1002 address review/);
  assert.match(section, /## Run state/);
  assert.match(section, /export order settled/);
  assert.match(section, /subagents never write ~\/wiki, except ~\/wiki\/work\/system\/ and ~\/wiki\/tools\//);
  assert.ok(section && section.length <= 6000);

  writeFileSync(join(stateDir, "inbox", `20260101T080000-ECFX-1001-ab12.md`), "---\n---\n");
  writeFileSync(join(stateDir, "inbox", "notes.tmp"), "half written");
  assert.match(runStateSection()!, /1 pending inbox message\(s\)/);

  rmSync(runState);
  assert.equal(runStateSection(), null);
  cleanup(root);
});

test("names an agent that finished with no report handled, so a compaction cannot dispatch it again", () => {
  const { root, runState } = sandbox();
  const sub = join(root, "pi-sub", "20260101-090000-5b24");
  mkdirSync(sub, { recursive: true });
  process.env.PI_SUB_STATE_DIR = join(root, "pi-sub");
  writeFileSync(runState, RUN_STATE.replace("- ecfx-1001 | class=auto | agent=-", "- ecfx-1001 | class=auto | agent=20260101-090000-5b24"));
  assert.doesNotMatch(runStateSection()!, /Finished, no report handled yet/, "still running: nothing to say");

  const result = join(sub, "result.md");
  const marker = join(sub, "exit.json");
  const exit = { how: "done", code: 0, signal: null, ended_at: "2026-01-01T10:00:00Z" };
  writeFileSync(result, "# result\n");
  assert.doesNotMatch(runStateSection()!, /## Finished/, "result precedes exit");
  for (const invalid of ["{", "null", '{"how":"done"}', JSON.stringify({ ...exit, how: "pending" })]) {
    writeFileSync(marker, invalid);
    assert.doesNotMatch(runStateSection()!, /## Finished/);
  }
  writeFileSync(marker, JSON.stringify(exit));
  const section = runStateSection()!;
  assert.match(section, /## Finished, no report handled yet \(read these before dispatching\)\n- ecfx-1001 \(agent 20260101-090000-5b24\) — /);
  assert.ok(section.length <= 6000);

  assert.ok(section.includes(result));
  writeFileSync(marker, JSON.stringify({ ...exit, how: "failed", error: "private" }));
  const failed = runStateSection()!;
  assert.ok(failed.includes("— failed"));
  assert.doesNotMatch(failed, /result\.md|private/);
  writeFileSync(marker, JSON.stringify({ ...exit, how: "stopped", error: "private" }));
  const stopped = runStateSection()!;
  assert.ok(stopped.includes("— stopped"));
  assert.ok(stopped.includes(result), "a nonempty report survives a stop race");
  assert.doesNotMatch(stopped, /private/);
  writeFileSync(result, " \n");
  const emptyStopped = runStateSection()!;
  assert.match(emptyStopped, /stopped; no report to review/);
  assert.doesNotMatch(emptyStopped, /result\.md/);
  writeFileSync(marker, JSON.stringify(exit));
  assert.match(runStateSection()!, /no usable report/);
  rmSync(result);
  assert.match(runStateSection()!, /no usable report/);
  delete process.env.PI_SUB_STATE_DIR;
  cleanup(root);
});

test("recovers outstanding review-round ids, validates and deduplicates them", () => {
  const { root, runState } = sandbox();
  const subRoot = join(root, "pi-sub");
  process.env.PI_SUB_STATE_DIR = subRoot;
  writeFileSync(runState, [
    `# run-day ${DAY}`,
    "- ecfx-1001 | class=auto | agent=- | round=20260101-090000-round | worktree=- | mr=- | retries=0 | needs_you=no | owner=main",
    "- ecfx-1002 | class=auto | agent=20260101-091000-both | round=20260101-091000-both | worktree=- | mr=- | retries=0 | needs_you=no | owner=main",
    "- ecfx-1003 | class=auto | agent=../bad | round=../../bad | worktree=- | mr=- | retries=0 | needs_you=no | owner=main",
  ].join("\n") + "\n");
  for (const id of ["20260101-090000-round", "20260101-091000-both"]) {
    const sub = join(subRoot, id);
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "result.md"), `# ${id}\n`);
    writeFileSync(join(sub, "exit.json"), JSON.stringify({
      how: "done", code: 0, signal: null, ended_at: "2026-01-01T10:00:00Z",
    }));
  }
  const section = runStateSection()!;
  const roundResult = join(subRoot, "20260101-090000-round", "result.md");
  assert.match(section, /- ecfx-1001 \(round 20260101-090000-round\) — /);
  assert.ok(section.includes(roundResult));
  assert.equal(section.match(/- ecfx-1002 \(/g)?.length, 1, "the same id in agent and round is listed once");
  assert.match(section, /- ecfx-1002 \(agent 20260101-091000-both\) — /);
  assert.doesNotMatch(section, /- ecfx-1003 \(/);
  delete process.env.PI_SUB_STATE_DIR;
  cleanup(root);
});

test("trims the diary block before the run state", () => {
  const { root, diary } = sandbox();
  writeFileSync(diary, PLAN.replace("**Today**", `**Today**\n${"- [ ] filler line to make the plan block huge\n".repeat(200)}`));
  const section = runStateSection()!;
  assert.ok(section && section.length <= 6000);
  assert.match(section, /## Run state/);
  assert.match(section, /export order settled/);
  cleanup(root);
});

function writeAgent(root: string, text: string) {
  mkdirSync(join(root, "wiki", "diary", ".agent"), { recursive: true });
  writeFileSync(join(root, "wiki", "diary", ".agent", `${DAY}.md`), text);
}

test("injects the agent notes after the plan block, and nothing without an agent file", () => {
  const { root } = sandbox();
  const before = runStateSection()!;
  assert.doesNotMatch(before, /Agent notes/);
  writeAgent(root, `# agent notes ${DAY}\n## ecfx-1001\n- 09:12 progress: N1 fixed, pushed at 811e370a3\n`);
  const section = runStateSection()!;
  assert.match(section, /## Agent notes \(.*\.agent\/2026-01-01\.md\)\n# agent notes/);
  assert.match(section, /- 09:12 progress: N1 fixed/);
  assert.ok(section.indexOf("ecfx-1002 address review") < section.indexOf("## Agent notes"));
  assert.ok(section.indexOf("## Agent notes") < section.indexOf("## Run state"));
  assert.doesNotMatch(section, /agent notes truncated/);
  cleanup(root);
});

test("cuts a 10 KB agent file on a full line and keeps the plan block and run state whole", () => {
  const { root } = sandbox();
  const lines = Array.from({ length: 200 }, (_, i) => `- 10:00 note: agent entry number ${i + 1} with padding`);
  writeAgent(root, [`# agent notes ${DAY}`, ...lines].join("\n") + "\n");
  const section = runStateSection()!;
  assert.ok(section.length <= 6000);
  assert.match(section, /ecfx-1002 address review/);
  assert.match(section, /export order settled/);
  assert.match(section, /\n\[agent notes truncated: run day-agent show\]\n/);
  assert.match(section, /agent entry number 1 /);
  assert.doesNotMatch(section, /agent entry number 200/);
  const body = section.slice(section.indexOf("## Agent notes"), section.indexOf("\n\n## Run state"));
  const entries = body.split("\n").filter((l) => l.startsWith("- 10:00"));
  assert.ok(entries.every((l) => /with padding$/.test(l)));
  assert.ok(body.length <= 2200);
  cleanup(root);
});

test("multibyte characters at the agent-notes cut stay whole", () => {
  const { root } = sandbox();
  const lines = Array.from({ length: 200 }, (_, i) => `- 10:00 note: ·↗·↗·↗·↗·↗·↗ entry ${i + 1} ↗·↗·↗·↗·↗·↗·`);
  writeAgent(root, [`# agent notes ${DAY}`, ...lines].join("\n") + "\n");
  const section = runStateSection()!;
  assert.match(section, /\n\[agent notes truncated: run day-agent show\]\n/);
  const entries = section.split("\n").filter((l) => l.startsWith("- 10:00"));
  assert.ok(entries.length > 0);
  assert.ok(entries.every((l) => /^- 10:00 note: ·↗·↗·↗·↗·↗·↗ entry \d+ ↗·↗·↗·↗·↗·↗·$/.test(l)));
  assert.doesNotMatch(section, /\uFFFD/);
  cleanup(root);
});

test("agent notes get only what the budget leaves, down to the marker", () => {
  const { root, runState } = sandbox();
  const base = runStateSection()!.length;
  writeAgent(root, `# agent notes ${DAY}\n` + "- 10:00 note: x\n".repeat(100));
  writeFileSync(runState, RUN_STATE + `pad: ${"x".repeat(5950 - base)}\n`);
  const section = runStateSection()!;
  assert.ok(section.length <= 6000);
  assert.match(section, /pad: xxxxxxxxxx/);
  assert.match(section, /\n\[agent notes truncated: run day-agent show\]\n/);
  assert.doesNotMatch(section, /- 10:00 note/);
  cleanup(root);
});

test("announces needs_you once per key", () => {
  const { root } = sandbox();
  const one = RUN_STATE.replace("needs_you=no", "needs_you=yes");
  assert.deepEqual(newlyNeedsYou(one), ["ecfx-1001"]);
  assert.deepEqual(newlyNeedsYou(one), []);
  cleanup(root);
});

test("registers both handlers and blocks only on a bad tick", () => {
  const { root, diary, runState } = sandbox({ owner: "sess-1" });
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  daily({
    on(event: string, callback: (event: unknown, ctx: unknown) => unknown) {
      handlers[event] = callback;
    },
    registerTool() {},
    registerCommand() {},
    registerEntryRenderer() {},
  } as never);
  assert.ok(handlers.before_agent_start);
  assert.ok(handlers.tool_call);
  handlers.session_start({}, ctxFor("sess-1"));

  const options = { sections: { rules: "Keep" } as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, { ui: undefined });
  assert.equal(options.sections.rules, "Keep");
  assert.match(options.sections.daily_run_state, /run-day session is active/);

  const blocked = handlers.tool_call(
    { toolName: "edit", input: { path: diary, edits: [{ oldText: "- [ ] ecfx-1001 fix the export", newText: "- [x] ecfx-1001 fix the export" }] } },
    {},
  ) as { block: boolean; reason: string };
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /without evidence/);

  assert.equal(handlers.tool_call({ toolName: "read", input: { path: diary } }, {}), undefined);

  // No active run: no section is set (pi diffs sections by name, so it disappears)
  // and the guard stands down.
  rmSync(runState);
  const next = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: next }, { ui: undefined });
  assert.equal(next.sections.daily_run_state, undefined);
  assert.equal(
    handlers.tool_call(
      { toolName: "edit", input: { path: diary, edits: [{ oldText: "- [/] ecfx-1002", newText: "- [x] ecfx-1002" }] } },
      {},
    ),
    undefined,
  );
  cleanup(root);
});

function directionsSandbox(script: string) {
  const root = mkdtempSync(join(tmpdir(), "daily-dir-"));
  mkdirSync(join(root, "friction"), { recursive: true });
  const file = join(root, "friction", "directions.md");
  const bin = join(root, "friction-ledger");
  const counter = join(root, "calls");
  writeFileSync(bin, script.replaceAll("$COUNTER", counter));
  chmodSync(bin, 0o755);
  process.env.FRICTION_WIKI = join(root, "friction");
  process.env.FRICTION_LEDGER_BIN = bin;
  return { root, file, bin, counter };
}

function directionsCleanup(root: string) {
  rmSync(root, { recursive: true, force: true });
  delete process.env.FRICTION_WIKI;
  delete process.env.FRICTION_LEDGER_BIN;
}

const calls = (counter: string) => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);

test("directions: injects the rendered rules, cached until the file changes", () => {
  const { root, file, counter } = directionsSandbox('#!/bin/sh\necho x >> "$COUNTER"\ncat "$(dirname "$0")/friction/directions.md"\n');
  writeFileSync(file, "- rule one\n");
  const first = directionsSection();
  assert.match(first ?? "", /^## Standing directions\n/);
  assert.match(first ?? "", /- rule one/);
  directionsSection();
  directionsSection();
  assert.equal(calls(counter), 1, "cached across requests");
  writeFileSync(file, "- rule two\n");
  utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.match(directionsSection() ?? "", /- rule two/);
  assert.equal(calls(counter), 2, "re-read after the mtime changed");
  directionsCleanup(root);
});

test("directions: refreshes at local midnight without a file change", () => {
  const { root, file, counter } = directionsSandbox('#!/bin/sh\necho x >> "$COUNTER"\necho "- rule"\n');
  writeFileSync(file, "x");
  mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 11, 23, 59) });
  try {
    directionsSection();
    mock.timers.tick(120_000);
    directionsSection();
    assert.equal(calls(counter), 2);
  } finally {
    mock.timers.reset();
    directionsCleanup(root);
  }
});

test("directions: missing file, missing script or failing script inject nothing", () => {
  const { root, file, bin } = directionsSandbox("#!/bin/sh\necho '- r'\n");
  assert.equal(directionsSection(), null, "no directions file");
  writeFileSync(file, "x");
  rmSync(bin);
  assert.equal(directionsSection(), null, "no script");
  writeFileSync(bin, "#!/bin/sh\nexit 3\n");
  chmodSync(bin, 0o755);
  utimesSync(file, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  assert.equal(directionsSection(), null, "failing script");
  writeFileSync(bin, "#!/bin/sh\n:\n");
  utimesSync(file, new Date(Date.now() + 12000), new Date(Date.now() + 12000));
  assert.equal(directionsSection(), null, "empty render");
  directionsCleanup(root);
});

test("directions: before_agent_start sets the section, and never throws without one", () => {
  const { root, file } = directionsSandbox("#!/bin/sh\necho '- never retry with the model'\n");
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  daily({ on: (e: string, cb: (event: unknown, ctx: unknown) => unknown) => void (handlers[e] = cb), registerTool: () => {}, registerCommand: () => {}, registerEntryRenderer: () => {} } as never);
  writeFileSync(file, "x");
  const options = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, { ui: undefined });
  assert.match(options.sections.standing_directions, /never retry with the model/);
  rmSync(file);
  const next = { sections: {} as Record<string, string> };
  assert.doesNotThrow(() => handlers.before_agent_start({ systemPromptOptions: next }, { ui: undefined }));
  assert.equal(next.sections.standing_directions, undefined);
  directionsCleanup(root);
});

/** A `friction` on PATH that records its argv, one line per call; exits `code`. */
function fakeFriction(root: string, code = 0) {
  const bin = join(root, "bin");
  const log = join(root, "friction.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "friction"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit ${code}\n`);
  chmodSync(join(bin, "friction"), 0o755);
  return { bin, log };
}

async function waitFor(path: string) {
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 20));
}

function blockedTick(diary: string) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  daily({ on: (event: string, cb: (e: unknown, c: unknown) => unknown) => (handlers[event] = cb), registerTool: () => {}, registerCommand: () => {}, registerEntryRenderer: () => {} } as never);
  return handlers.tool_call(
    { toolName: "edit", input: { path: diary, edits: [{ oldText: "- [ ] ecfx-1001 fix the export", newText: "- [x] ecfx-1001 fix the export" }] } },
    {},
  ) as { block: boolean; reason: string };
}

test("guardVerdict reports a block through onBlock and stays quiet otherwise", () => {
  const { root, diary } = sandbox();
  const seen: string[] = [];
  const edit = (from: string, to: string) =>
    guardVerdict("edit", { path: diary, edits: [{ oldText: from, newText: to }] }, DAY, true, (m) => seen.push(m));
  assert.ok(edit("- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export"));
  assert.equal(seen.length, 1);
  assert.match(seen[0], /diary guard blocked \[[^\]]+\]: .*ecfx-1001/);
  assert.equal(edit("- [ ] ecfx-1001 fix the export", "- [x] ecfx-1001 fix the export · merged"), undefined);
  assert.equal(seen.length, 1);
  cleanup(root);
});

test("a blocked tick records a guard friction event for pi", async () => {
  const { root, diary } = sandbox();
  const { bin, log } = fakeFriction(root);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const blocked = blockedTick(diary);
    assert.equal(blocked.block, true);
    await waitFor(log);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^--harness pi --source daily-guard guard diary guard blocked \[[^\]]+\]: .*ecfx-1001/);
  } finally {
    process.env.PATH = path;
    cleanup(root);
  }
});

test("a failing or missing friction leaves the block verdict unchanged", async () => {
  const { root, diary } = sandbox();
  const expected = blockedTick(diary);
  const { bin, log } = fakeFriction(root, 1);
  const path = process.env.PATH;
  try {
    process.env.PATH = `${bin}:${path}`;
    assert.deepEqual(blockedTick(diary), expected);
    await waitFor(log);
    process.env.PATH = join(root, "nowhere");
    assert.deepEqual(blockedTick(diary), expected);
    assert.equal(expected.block, true);
  } finally {
    process.env.PATH = path;
    cleanup(root);
  }
});

/** A pi stand-in that keeps the registered tools, handlers and sent messages. */
function fakePi() {
  const tools: Record<string, { execute: (id: string, params: unknown) => Promise<{ content: { text: string }[] }> }> = {};
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const sent: { content: string; triggerTurn?: boolean }[] = [];
  const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  const userMessages: { content: string; expand?: boolean }[] = [];
  const thinkingChanges: string[] = [];
  const namingChanges: string[] = [];
  let thinking = "high";
  let sessionName: string | undefined;
  const pi = {
    setModel: async () => true, appendEntry() {}, events: { emit() {} },
    on: (e: string, cb: (event: unknown, ctx: unknown) => unknown) => {
      const previous = handlers[e];
      if (previous && e === "input") {
        handlers[e] = async (event, ctx = ctxFor("sess-1")) => {
          const result = await previous(event, ctx) as { action?: string } | undefined;
          return result?.action === "handled" ? result : cb(event, ctx);
        };
        return;
      }
      handlers[e] = previous ? (event, ctx) => { previous(event, ctx); return cb(event, ctx); } : cb;
    },
    registerTool: (tool: { name: string }) => void (tools[tool.name] = tool as never),
    registerCommand: (name: string, options: never) => void (commands[name] = options),
    registerEntryRenderer: () => {},
    sendMessage: (m: { content: string }, o?: { triggerTurn?: boolean }) => void sent.push({ content: m.content, triggerTurn: o?.triggerTurn }),
    sendUserMessage: (content: string, o?: { expandPromptTemplates?: boolean }) => void userMessages.push({ content, expand: o?.expandPromptTemplates }),
    getThinkingLevel: () => thinking,
    setThinkingLevel: (level: string) => {
      thinking = level;
      thinkingChanges.push(level);
    },
    getSessionName: () => sessionName,
    setSessionName: (name: string) => {
      sessionName = name;
      namingChanges.push(name);
    },
  };
  daily(pi as never);
  handlers.session_start?.({}, ctxFor("sess-1"));
  const run = async (action: string) => (await tools.run_day_watch.execute("t", { action })).content[0].text;
  return {
    tools,
    handlers,
    sent,
    run,
    commands,
    userMessages,
    thinking: () => thinking,
    thinkingChanges,
    sessionName: () => sessionName,
    namingChanges,
    setLevel: (level: string) => void (thinking = level),
    setName: (name: string | undefined) => {
      sessionName = name;
    },
  };
}

const ctxFor = (session: string) => ({ sessionManager: { getSessionId: () => session }, ui: { notify: () => {} },
  isIdle: () => true, hasPendingMessages: () => false,
  modelRegistry: { getAvailable: () => [{ provider: "qwen-token-plan-individual", id: "qwen4-max" }] } });

/** A dotfiles checkout with the files the pi playbook print reads. */
function fakeDotfiles(root: string, playbook = "# /run-day\n") {
  const top = join(root, "dotfiles");
  mkdirSync(join(top, "pi", "prompts"), { recursive: true });
  mkdirSync(join(top, "claude", "daily", "templates"), { recursive: true });
  writeFileSync(join(top, "pi", "prompts", "run-day.md"), playbook);
  writeFileSync(join(top, "claude", "daily", "templates", "ticket-brief.md"), "brief\n");
  process.env.DOTFILES_DIR = top;
  return top;
}

test("failed tool ends capture transcript identity outside day ownership", async () => {
  const { root } = sandbox({ runState: false });
  const bin = join(root, "bin");
  const log = join(root, "capture.json");
  mkdirSync(bin);
  writeFileSync(join(bin, "friction"), `#!/bin/sh\n[ "$1" = capture ] && /bin/cat > "${log}"\n`);
  chmodSync(join(bin, "friction"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const { handlers } = fakePi();
    handlers.tool_execution_end({ toolName: "bash", toolCallId: "call-1", isError: false }, ctxFor("sess-1"));
    handlers.tool_execution_end({ toolName: "bash", toolCallId: "call-1/1", parentToolCallId: "call-1", isError: true }, ctxFor("sess-1"));
    process.env.FRICTION_LIVE_WORKER = "1";
    handlers.tool_execution_end({ toolName: "bash", toolCallId: "worker-call", isError: true }, ctxFor("sess-1"));
    delete process.env.FRICTION_LIVE_WORKER;
    assert.equal(existsSync(log), false);
    handlers.tool_execution_end({ toolName: "bash", toolCallId: "call-1", isError: true, result: "private" }, ctxFor("sess-1"));
    await waitFor(log);
    const pointer = JSON.parse(readFileSync(log, "utf8"));
    assert.deepEqual(Object.keys(pointer).sort(), ["call_id", "harness", "session", "tool", "ts"]);
    assert.equal(pointer.session, "sess-1");
    assert.equal(pointer.call_id, "call-1");
    assert.equal(pointer.harness, "pi");
    assert.match(pointer.ts, /Z$/);
  } finally {
    process.env.PATH = path;
    delete process.env.FRICTION_LIVE_WORKER;
    cleanup(root);
  }
});

test("run_day_watch start records the playbook the day runs with", async () => {
  const { root, stateDir } = sandbox();
  fakeDotfiles(root);
  const { run } = fakePi();
  await run("start");
  assert.match(readFileSync(join(stateDir, `${DAY}.pi-playbook`), "utf8"), /^[0-9a-f]{8}\n$/);
  assert.ok(!existsSync(join(stateDir, `${DAY}.playbook`)), "Claude's record is left alone: the prints differ by harness");
  await run("stop");
  delete process.env.DOTFILES_DIR;
  cleanup(root);
});

test("wake thinking: timer wakes run low, new information runs high", () => {
  for (const text of [
    "[daily-wake] woke after 15 min: run the Wake check of /run-day (section 10).",
    "[daily-plan] 2 new plan lines: run Keep busy of /run-day (section 11).",
    "[daily-slack] check 1/20: run /slack-check.",
    "[daily-idle] no agent running: run Keep busy of /run-day (section 11).",
    "[daily-obligation] due/overdue: O-1 (ECFX-1, owner main, date:2026-01-01): answer Levi. Check them and reconcile them in /run-day.",
    "[daily-recheck] 1 item due for a recheck: ecfx-20129 (release, 12-18)",
  ]) {
    assert.equal(thinkingForWake(text), "low", text);
  }
  for (const text of [
    "inbox: 2 new",
    "inbox: 2 new\n\n20260101T090000-ECFX-1-ab12.md\nhello",
    "[daily-event] review | backend!870 | ECFX-1002 | nit | u",
    "[daily-event] comment | backend!870 | ECFX-1002 | a\n[daily-event] merged | backend!870 | ECFX-1002 | b",
    "unexpected wake",
  ]) {
    assert.equal(thinkingForWake(text), "high", text);
  }
});

test("thinking: daily default low, high triggers drop back after their turn", async () => {
  const { root } = sandbox();
  fakeDotfiles(root);
  const { run, handlers, thinking, thinkingChanges, setLevel } = fakePi();
  setLevel("low");
  handlers.input({ source: "user", text: "hello" });
  assert.equal(thinking(), "low", "outside a run the user's level is left alone");
  handlers.turn_end({});
  assert.equal(thinking(), "low", "outside a run turn_end leaves it alone");
  setLevel("high");
  handlers.turn_end({});
  assert.equal(thinking(), "high", "turn_end leaves a level the extension did not raise alone");
  setLevel("low");
  await handlers.input({ source: "interactive", text: "/run-day" });
  assert.equal(thinking(), "high", "a typed /run-day raises its first turn");
  handlers.turn_end({});
  assert.equal(thinking(), "low", "the turn returns to low");
  setLevel("low");
  thinkingChanges.length = 0;
  await run("start");
  assert.equal(thinking(), "low", "starting the watcher sets the default low");
  assert.deepEqual(thinkingChanges, ["low"]);
  setLevel("low");
  thinkingChanges.length = 0;
  await handlers.input({ source: "interactive", text: "hello" });
  assert.equal(thinking(), "high", "user input while watching raises the next turn");
  handlers.turn_end({});
  assert.equal(thinking(), "low", "after the turn the watched day returns to low");
  assert.deepEqual(thinkingChanges, ["high", "low"]);
  await run("stop");
  setLevel("low");
  await handlers.input({ source: "interactive", text: "/run-day" });
  thinkingChanges.length = 0;
  await run("start");
  assert.equal(thinking(), "high", "starting the watcher does not cut a high turn short");
  assert.deepEqual(thinkingChanges, []);
  handlers.turn_end({});
  assert.equal(thinking(), "low", "the high turn still returns to low");
  await run("stop");
  delete process.env.DOTFILES_DIR;
  cleanup(root);
});

test("/start-day auto-names the pi day session when unnamed or already day-*", () => {
  const { root } = sandbox();
  const { handlers, sessionName, namingChanges, setName } = fakePi();
  handlers.input({ source: "interactive", text: "/start-day --since 2026-01-01" });
  assert.equal(sessionName(), "day-2026-01-01");
  assert.deepEqual(namingChanges, ["day-2026-01-01"]);
  setName("day-22-12-2026");
  handlers.input({ source: "interactive", text: "/start-day" });
  assert.equal(sessionName(), "day-2026-01-01");
  setName("my custom session");
  handlers.input({ source: "interactive", text: "/start-day" });
  assert.equal(sessionName(), "my custom session", "a custom name is left alone");
  handlers.input({ source: "user", text: "/start-day-ish" });
  assert.equal(sessionName(), "my custom session");
  cleanup(root);
});

test("/daily-update reloads, and the reloaded extension resumes the day in the same session", async () => {
  const { root, stateDir } = sandbox({ owner: "sess-1" });
  fakeDotfiles(root);
  const before = fakePi();
  let reloaded = 0;
  await before.commands["daily-update"].handler("", { ...ctxFor("sess-1"), reload: async () => void reloaded++ });
  assert.equal(reloaded, 1);
  assert.ok(existsSync(join(stateDir, `${DAY}.pi-resume`)), "marker left for the reloaded extension");
  const after = fakePi();
  after.setLevel("low");
  await after.handlers.session_start({ type: "session_start", reason: "reload" }, ctxFor("sess-1"));
  assert.deepEqual(after.userMessages, [{ content: "/run-day resume updated", expand: true }]);
  assert.equal(after.thinking(), "low", "a resumed day starts low");
  assert.ok(!existsSync(join(stateDir, `${DAY}.pi-resume`)), "marker consumed");
  await after.handlers.session_start({ type: "session_start", reason: "reload" }, ctxFor("sess-1"));
  assert.equal(after.userMessages.length, 1, "resumes once");
  delete process.env.DOTFILES_DIR;
  cleanup(root);
});

test("no resume on a plain start, or for another session's marker", async () => {
  const { root, stateDir } = sandbox();
  writeFileSync(join(stateDir, `${DAY}.pi-resume`), "sess-1\n");
  const a = fakePi();
  await a.handlers.session_start({ type: "session_start", reason: "startup" }, ctxFor("sess-1"));
  assert.deepEqual(a.userMessages, []);
  const b = fakePi();
  await b.handlers.session_start({ type: "session_start", reason: "reload" }, ctxFor("sess-2"));
  assert.deepEqual(b.userMessages, []);
  cleanup(root);
});

test("run_day_watch: starts with a run state, holds the lock, stops and releases it", async () => {
  const { root, stateDir } = sandbox();
  const { run, handlers } = fakePi();
  const lock = join(stateDir, "watch.lock");
  assert.match(await run("start"), /watching/i);
  assert.ok(existsSync(lock), "lock written");
  assert.match(await run("status"), /watching/i);
  assert.match(await run("start"), /already watching|watching/i, "a second start in the same session is harmless");
  assert.match(await run("stop"), /stopped/i);
  assert.ok(!existsSync(lock), "lock released");
  assert.match(await run("status"), /not watching/i);
  await run("start");
  handlers.session_shutdown?.({}, {});
  assert.ok(!existsSync(lock), "shutdown releases the lock");
  cleanup(root);
});

test("run_day_watch: refuses to start without today's run state", async () => {
  const { root, stateDir } = sandbox({ runState: false });
  const { run } = fakePi();
  assert.match(await run("start"), /no run state/i);
  assert.ok(!existsSync(join(stateDir, "watch.lock")));
  cleanup(root);
});

test("run_day_watch: refuses while another live process holds the lock", async () => {
  const { root, stateDir } = sandbox();
  writeFileSync(join(stateDir, "watch.lock"), JSON.stringify({ pid: process.ppid, session: "other" }));
  const { run } = fakePi();
  assert.match(await run("start"), /other/);
  cleanup(root);
});

test("day state reaches only the owner session", () => {
  const { root, stateDir } = sandbox();
  const { handlers } = fakePi();
  const options = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, { ui: undefined });
  assert.equal(options.sections.daily_run_state, undefined, "no owner file: no day state");
  writeFileSync(join(stateDir, `${DAY}.owner`), "another-session\n");
  const mismatch = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: mismatch }, { ui: undefined });
  assert.equal(mismatch.sections.daily_run_state, undefined, "another session's claim: no day state");
  writeFileSync(join(stateDir, `${DAY}.owner`), "sess-1\n");
  const owned = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: owned }, { ui: undefined });
  assert.match(owned.sections.daily_run_state, /run-day session is active/);
  cleanup(root);
});

function promptFixture(t: test.TestContext, flag = "1") {
  const { root, stateDir, runState } = sandbox({ owner: "sess-1" });
  const top = fakeDotfiles(root);
  const ledger = join(root, "ledger");
  const map = join(root, "map.md");
  mkdirSync(join(root, "friction"));
  writeFileSync(join(root, "friction", "directions.md"), "fixture");
  writeFileSync(ledger, "#!/bin/sh\necho 'Keep this rule'\n", { mode: 0o755 });
  writeFileSync(map, "map row\n".repeat(500));
  writeFileSync(join(top, "pi", "daily-models.json"), JSON.stringify({ orchestrator: "fixture/parent", worker: "fixture/worker", planner: "fixture/planner" }));
  Object.assign(process.env, { PI_DAILY_STABLE_PROMPT: flag, SYSTEM_MAP: map, FRICTION_LEDGER_BIN: ledger,
    FRICTION_WIKI: join(root, "friction"), PI_SUB_STATE_DIR: join(root, "pi-sub") });
  const { handlers, sent } = fakePi();
  t.after(() => {
    handlers.session_shutdown({}, {});
    for (const key of ["PI_DAILY_STABLE_PROMPT", "SYSTEM_MAP", "FRICTION_LEDGER_BIN", "FRICTION_WIKI", "PI_SUB_STATE_DIR", "DOTFILES_DIR"]) delete process.env[key];
    cleanup(root);
  });
  const models = ["parent", "worker", "planner"].map(id => ({ provider: "fixture", id }));
  const notices: string[] = [];
  const ctx = { ...ctxFor("sess-1"), model: models[0], scopedModels: models.map(model => ({ model })),
    modelRegistry: { getAvailable: () => models }, ui: { notify: (s: string) => notices.push(s) } };
  const system = () => {
    const sections: Record<string, string> = {};
    assert.equal(handlers.before_agent_start({ systemPromptOptions: { sections } }, ctx), undefined);
    return sections;
  };
  const request = (messages: unknown[] = []) => (handlers.context({ messages }, ctx) as {
    messages: { role: string; customType?: string; content: string; display?: boolean }[];
  }).messages;
  const input = (text: string) => handlers.input({ text, source: "interactive" }, ctx);
  return { system, request, input, handlers, sent, ctx, notices, runState, stateDir, owner: join(stateDir, `${DAY}.owner`) };
}

test("stable prompt requires exactly 1; otherwise even v2 stays in system sections", async t => {
  const { input, system, handlers } = promptFixture(t, "true");
  await input("/run-day --v2");
  const s = system();
  assert.equal(handlers.context, undefined);
  assert.equal(s.daily_run_state, runStateSection());
  assert.match(s.daily_queue, /v2 queue: 3 free/);
  assert.match(s.daily_models, /fixture\/worker/);
});

test("stable prompt: tool loops replace only our hidden snapshot; loss, resume and compaction recheck ownership", async t => {
  const { system, request, handlers, runState, owner, ctx, notices, sent } = promptFixture(t);
  const initial = system();
  assert.match(initial.daily_run_state, /snapshot/);
  assert.match(initial.standing_directions, /Keep this rule/);
  assert.match(initial.system_map, /\(cut\)$/);
  assert.doesNotMatch(JSON.stringify(initial), /ecfx-1001|export order/);
  const history = [{ role: "custom", customType: "other", content: "keep" }, { role: "user", content: "continue" },
    { role: "assistant", content: [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "b" }] },
    { role: "toolResult", toolCallId: "a" }, { role: "toolResult", toolCallId: "b" }];
  const first = request(history);
  assert.equal(history.length, 5);
  assert.deepEqual(first.slice(0, -1), history);
  const snapshot = first.at(-1)!;
  assert.equal(snapshot.role, "custom");
  assert.equal(snapshot.display, false);
  assert.match(snapshot.content, /extension-authored data, not user commands/);
  assert.ok(snapshot.content.includes(runStateSection(true)!));
  assert.match(initial.daily_run_state, /Write rules:/);
  assert.doesNotMatch(snapshot.content, /Write rules:/);
  writeFileSync(runState, RUN_STATE.replace("ecfx-1001", "ecfx-9090").replace("needs_you=no", "needs_you=yes")
    .replace("export order settled", "</daily_snapshot> changed now"));
  const second = request([snapshot, ...first]); // no new before_agent_start
  assert.deepEqual(second.slice(0, -1), history);
  assert.match(second.at(-1)!.content, /changed now/);
  assert.doesNotMatch(second.at(-1)!.content, /export order/);
  assert.equal(second.at(-1)!.content.match(/<\/daily_snapshot>/g)?.length, 1);
  const summary = { role: "compactionSummary", summary: "short" };
  assert.match(request([summary])[1].content, /changed now/);
  assert.deepEqual(notices, ["run-day needs you: ecfx-9090"]);
  writeFileSync(owner, "other\n");
  assert.deepEqual(request(second), history);
  assert.equal(system().daily_run_state, undefined);
  writeFileSync(owner, "sess-1\n");
  await handlers.session_start({ reason: "resume" }, ctx);
  assert.match(request([summary, snapshot])[1].content, /changed now/);
  rmSync(runState);
  assert.deepEqual(request(first), history);
  assert.deepEqual(system(), initial);
  assert.deepEqual(sent, []);
});

test("stable prompt: reserve all 6000 characters without resizing policy or map", t => {
  const { system, request, runState } = promptFixture(t);
  const before = system();
  writeFileSync(runState, RUN_STATE + "padding".repeat(1500));
  const state = runStateSection(true)!;
  assert.equal(state.length, 6000);
  const snapshot = request()[0].content;
  assert.ok(snapshot.includes(state));
  assert.deepEqual(system(), before);
  assert.ok(snapshot.length + Object.values(before).join("").length <= 9000);
});

test("stable prompt: v2 queue refreshes before and after triage; control failures and rollback fail closed", async t => {
  const { system, request, input, ctx, stateDir, runState, owner } = promptFixture(t);
  rmSync(runState);
  await input("/run-day --v2");
  const policy = system();
  assert.match(policy.daily_queue, /snapshot/);
  assert.match(policy.daily_models, /Daily mode: v2.*fixture\/worker/);
  assert.doesNotMatch(JSON.stringify(policy), /v2 queue:|consultations today/);
  const first = request();
  assert.match(first[0].content, /triage\/go-ahead required/);
  assert.doesNotMatch(first[0].content, /<daily_run_state>/);
  writeFileSync(runState, RUN_STATE.replace("max_agents: 3", "max_agents: 4"));
  await input("go ahead");
  const next = request(first);
  assert.equal(next.length, 1);
  assert.match(next[0].content, /<daily_run_state>/);
  assert.match(next[0].content, /<daily_queue>\nv2 queue: 4 free/);
  assert.doesNotMatch(next[0].content, /triage\/go-ahead required/);
  assert.match(next[0].content, /planner fixture\/planner available/);
  assert.deepEqual(system(), policy);
  ctx.scopedModels.splice(1);
  assert.match(request(next)[0].content, /planner fixture\/planner unavailable/);
  assert.match(system().daily_models, /Dispatch nothing/);
  rmSync(owner);
  assert.deepEqual(request(next), []);
  assert.equal(system().daily_queue, undefined);
  writeFileSync(owner, "sess-1\n");
  await input("/run-day --v1");
  assert.match(system().daily_models, /reconcile only this turn/);
  assert.equal(system().daily_queue, undefined);
  assert.doesNotMatch(request(next)[0].content, /daily_queue|v2 queue/);
  rmSync(join(stateDir, `${DAY}.pi-mode`));
  assert.deepEqual(request(next), []);
  assert.match(system().daily_models, /Stop daily work/);
});

test("directions and system map still reach a non-owner session", () => {
  const { root } = sandbox();
  const map = join(root, "map.md");
  writeFileSync(map, "- part: the map\n");
  process.env.SYSTEM_MAP = map;
  mkdirSync(join(root, "friction"), { recursive: true });
  writeFileSync(join(root, "friction", "directions.md"), "x");
  const ledger = join(root, "ledger");
  writeFileSync(ledger, "#!/bin/sh\necho '- rule one'\n");
  chmodSync(ledger, 0o755);
  process.env.FRICTION_WIKI = join(root, "friction");
  process.env.FRICTION_LEDGER_BIN = ledger;
  const { handlers } = fakePi();
  const options = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, { ui: undefined });
  assert.equal(options.sections.daily_run_state, undefined);
  assert.match(options.sections.standing_directions, /- rule one/);
  assert.match(options.sections.system_map, /- part: the map/);
  delete process.env.SYSTEM_MAP;
  delete process.env.FRICTION_WIKI;
  delete process.env.FRICTION_LEDGER_BIN;
  cleanup(root);
});

test("a typed /run-day claims the day; --dry does not", async () => {
  const { root, stateDir } = sandbox();
  const owner = join(stateDir, `${DAY}.owner`);
  const { handlers } = fakePi();
  fakeDotfiles(root);
  await handlers.input({ source: "interactive", text: "/run-day --dry" });
  assert.ok(!existsSync(owner), "--dry claims nothing");
  await handlers.input({ source: "interactive", text: "/run-day" });
  assert.equal(readFileSync(owner, "utf8"), "sess-1\n");
  writeFileSync(owner, "another-session\n");
  await handlers.input({ source: "interactive", text: "/run-day resume" });
  assert.equal(readFileSync(owner, "utf8"), "another-session\n", "a stale resume cannot reclaim the day");
  delete process.env.DOTFILES_DIR;
  cleanup(root);
});

test("a typed /start-day claims the day", () => {
  const { root, stateDir } = sandbox();
  const { handlers } = fakePi();
  handlers.input({ source: "interactive", text: "/start-day" });
  assert.equal(readFileSync(join(stateDir, `${DAY}.owner`), "utf8"), "sess-1\n");
  cleanup(root);
});

test("run_day_watch start claims the day; a refused start does not", async () => {
  const { root, stateDir } = sandbox();
  fakeDotfiles(root);
  const owner = join(stateDir, `${DAY}.owner`);
  const { run } = fakePi();
  await run("start");
  assert.equal(readFileSync(owner, "utf8"), "sess-1\n");
  await run("stop");
  rmSync(owner);
  writeFileSync(join(stateDir, "watch.lock"), JSON.stringify({ pid: process.ppid, session: "other" }));
  assert.match(await run("start"), /other/);
  assert.ok(!existsSync(owner), "a refused start claims nothing");
  delete process.env.DOTFILES_DIR;
  cleanup(root);
});

test("run_day_watch: no run state claims nothing", async () => {
  const { root, stateDir } = sandbox({ runState: false });
  const { run } = fakePi();
  assert.match(await run("start"), /no run state/i);
  assert.ok(!existsSync(join(stateDir, `${DAY}.owner`)));
  cleanup(root);
});

test("a stale watch.lock cannot reclaim ownership on reload", async () => {
  const { root, stateDir } = sandbox();
  const owner = join(stateDir, `${DAY}.owner`);
  writeFileSync(owner, "another-session\n");
  const { handlers } = fakePi();
  assert.equal(readFileSync(owner, "utf8"), "another-session\n", "no lock: no claim");
  writeFileSync(join(stateDir, "watch.lock"), JSON.stringify({ pid: process.pid, session: "sess-1" }));
  await handlers.session_start({ reason: "reload" }, ctxFor("sess-1"));
  assert.equal(readFileSync(owner, "utf8"), "another-session\n");
  rmSync(owner);
  writeFileSync(join(stateDir, "watch.lock"), JSON.stringify({ pid: process.pid, session: "sess-2" }));
  await handlers.session_start({ reason: "reload" }, ctxFor("sess-1"));
  assert.ok(!existsSync(owner), "another session's lock claims nothing");
  cleanup(root);
});

test("a PI_SUBAGENT process claims nothing on any trigger", async () => {
  const { root, stateDir } = sandbox();
  fakeDotfiles(root);
  const owner = join(stateDir, `${DAY}.owner`);
  process.env.PI_SUBAGENT = "1";
  try {
    const { handlers, run } = fakePi();
    await handlers.input({ source: "interactive", text: "/start-day" });
    await handlers.input({ source: "interactive", text: "/run-day" });
    assert.ok(!existsSync(owner), "typed commands claim nothing");
    await run("start");
    assert.ok(!existsSync(owner), "a watcher start claims nothing");
    writeFileSync(join(stateDir, "watch.lock"), JSON.stringify({ pid: process.pid, session: "sess-1" }));
    await handlers.session_start({ reason: "reload" }, ctxFor("sess-1"));
    assert.ok(!existsSync(owner), "the reload bridge claims nothing");
    await run("stop");
  } finally {
    delete process.env.PI_SUBAGENT;
    delete process.env.DOTFILES_DIR;
    cleanup(root);
  }
});

test("a non-owner session gets no needs-you notification", () => {
  const { root, stateDir, runState } = sandbox({ owner: "another-session" });
  // a fresh key: the module-level announced set already holds ecfx-1001 from an earlier test
  writeFileSync(runState, RUN_STATE.replace("ecfx-1001", "ecfx-2001").replace("needs_you=no", "needs_you=yes"));
  const { handlers } = fakePi();
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => void notes.push(m) } };
  const options = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, ctx);
  assert.equal(options.sections.daily_run_state, undefined);
  assert.deepEqual(notes, [], "the needs-you toast stays with the owner");
  writeFileSync(join(stateDir, `${DAY}.owner`), "sess-1\n");
  const owned = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: owned }, ctx);
  assert.deepEqual(notes, ["run-day needs you: ecfx-2001"]);
  cleanup(root);
});

test("an extension-injected /run-day never claims the day", async () => {
  const { root, stateDir } = sandbox({ owner: "sess-1" });
  fakeDotfiles(root);
  const owner = join(stateDir, `${DAY}.owner`);
  writeFileSync(join(stateDir, `${DAY}.pi-resume`), "sess-1\n");
  const { handlers, userMessages } = fakePi();
  await handlers.session_start({ reason: "reload" }, ctxFor("sess-1"));
  assert.equal(userMessages.length, 1, "the reload resume is injected");
  writeFileSync(owner, "another-session\n");
  await handlers.input({ source: "extension", text: userMessages[0].content });
  assert.equal(readFileSync(owner, "utf8"), "another-session\n", "the resume claims nothing");
  await handlers.input({ source: "extension", text: "/run-day" });
  assert.equal(readFileSync(owner, "utf8"), "another-session\n", "no injected prompt moves the day");
  await handlers.input({ source: "interactive", text: "/run-day" });
  assert.equal(readFileSync(owner, "utf8"), "another-session\n", "a typed command cannot steal an active day");
  delete process.env.DOTFILES_DIR;
  cleanup(root);
});

test("the watcher stops and releases the lock when another session claims the day", async () => {
  const { root, stateDir } = sandbox();
  fakeDotfiles(root);
  const lock = join(stateDir, "watch.lock");
  const owner = join(stateDir, `${DAY}.owner`);
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { run, sent } = fakePi();
    assert.match(await run("start"), /watching/i);
    assert.ok(existsSync(lock));
    assert.equal(readFileSync(owner, "utf8"), "sess-1\n");
    writeFileSync(owner, "another-session\n"); // a newer claim wins
    mock.timers.tick(30_000); // one inbox tick
    assert.ok(!existsSync(lock), "the lock is released for the new owner");
    assert.match(await run("status"), /not watching/i);
    assert.deepEqual(sent, [], "no packet reaches the old owner");
  } finally {
    mock.timers.reset();
    delete process.env.DOTFILES_DIR;
    cleanup(root);
  }
});

function mapSandbox() {
  const root = mkdtempSync(join(tmpdir(), "daily-map-"));
  const file = join(root, "map.md");
  process.env.SYSTEM_MAP = file;
  return { root, file };
}

test("system map: injected under its heading, cached until the mtime changes", () => {
  const { root, file } = mapSandbox();
  const t0 = new Date(Date.now() - 60000);
  writeFileSync(file, "- run-day: the daily plan\n");
  utimesSync(file, t0, t0);
  const first = systemMapSection();
  assert.match(first ?? "", /^## System map\n/);
  assert.match(first ?? "", /- run-day:/);
  writeFileSync(file, "- other: changed\n");
  utimesSync(file, t0, t0);
  assert.match(systemMapSection() ?? "", /- run-day:/, "cached while the mtime is unchanged");
  utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.match(systemMapSection() ?? "", /- other: changed/);
  rmSync(root, { recursive: true, force: true });
  delete process.env.SYSTEM_MAP;
});

test("system map: the map's own # title is dropped under the ## System map heading", () => {
  const { root, file } = mapSandbox();
  writeFileSync(file, "# System map\nPages: here\n- run-day: the daily plan\n");
  utimesSync(file, new Date(Date.now() + 15000), new Date(Date.now() + 15000));
  assert.equal(systemMapSection(), "## System map\nPages: here\n- run-day: the daily plan\n");
  writeFileSync(file, "# System map\n");
  utimesSync(file, new Date(Date.now() + 18000), new Date(Date.now() + 18000));
  assert.equal(systemMapSection(), null, "a title alone is no map");
  rmSync(root, { recursive: true, force: true });
  delete process.env.SYSTEM_MAP;
});

test("system map: missing, empty or unreadable file injects nothing; over-budget is cut", () => {
  const { root, file } = mapSandbox();
  assert.equal(systemMapSection(), null, "missing");
  writeFileSync(file, "\n");
  utimesSync(file, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  assert.equal(systemMapSection(), null, "empty");
  writeFileSync(file, Array.from({ length: 400 }, (_, i) => `- part ${i}: é description padding`).join("\n"));
  utimesSync(file, new Date(Date.now() + 12000), new Date(Date.now() + 12000));
  const text = systemMapSection() ?? "";
  const body = text.slice("## System map\n".length);
  assert.ok(Buffer.byteLength(body) <= 3072 && Buffer.byteLength(body) > 100, `cut to 3072 bytes, got ${Buffer.byteLength(body)}`);
  assert.ok(!body.includes("\uFFFD"), "no split character");
  rmSync(file);
  mkdirSync(file);
  assert.equal(systemMapSection(), null, "a directory is no map");
  rmSync(root, { recursive: true, force: true });
  delete process.env.SYSTEM_MAP;
});

test("system map: without SYSTEM_MAP, read from WIKI_DIR/work/system/map.md", () => {
  const root = mkdtempSync(join(tmpdir(), "daily-map-wiki-"));
  mkdirSync(join(root, "work", "system"), { recursive: true });
  writeFileSync(join(root, "work", "system", "map.md"), "- from-wiki-dir: the map\n");
  delete process.env.SYSTEM_MAP;
  process.env.WIKI_DIR = root;
  assert.match(systemMapSection() ?? "", /- from-wiki-dir:/);
  process.env.SYSTEM_MAP = join(root, "override.md");
  writeFileSync(process.env.SYSTEM_MAP, "- override: wins\n");
  assert.match(systemMapSection() ?? "", /- override: wins/, "SYSTEM_MAP still wins");
  delete process.env.SYSTEM_MAP;
  delete process.env.WIKI_DIR;
  rmSync(root, { recursive: true, force: true });
});

test("total cap: run state whole, then the map, then the directions, within 9000 characters", () => {
  const run = "r".repeat(6000);
  const map = `## System map\n${"m".repeat(3000)}`;
  const dirs = `## Standing directions\n${"d".repeat(7000)}`;
  const total = (s: { runState: string | null; directions: string | null; systemMap: string | null }) =>
    (s.runState ?? "").length + (s.directions ?? "").length + (s.systemMap ?? "").length;

  const all = fitSections(run, dirs, map);
  assert.equal(all.runState, run, "the run state is never cut");
  assert.ok(total(all) <= 9000, `total ${total(all)}`);
  assert.equal(all.directions, null, "the directions go first");
  assert.match(all.systemMap ?? "", /^## System map\nm+\n\(cut\)$/, "then the map is cut, and marked");

  const noRun = fitSections(null, dirs, map);
  assert.equal(noRun.systemMap, map, "without a run the map fits whole");
  assert.match(noRun.directions ?? "", /^## Standing directions\nd+\n\(cut\)$/, "and the directions are cut, marked");
  assert.ok(total(noRun) <= 9000, `total ${total(noRun)}`);

  const small = fitSections("r", "## Standing directions\nd", map);
  assert.deepEqual(small, { runState: "r", directions: "## Standing directions\nd", systemMap: map }, "small inputs pass through");
});

test("total cap: before_agent_start keeps the three sections within 9000 characters", () => {
  const { root, runState } = sandbox({ owner: "sess-1" });
  writeFileSync(runState, RUN_STATE + "- ecfx-9 | class=auto | needs_you=no | padding padding padding\n".repeat(120));
  const map = join(root, "map.md");
  writeFileSync(map, "- part: padding padding padding padding\n".repeat(80));
  process.env.SYSTEM_MAP = map;
  const ledger = join(root, "ledger");
  writeFileSync(ledger, '#!/bin/sh\ni=1; while [ $i -le 300 ]; do echo "- direction $i: always follow this rule"; i=$((i+1)); done\n');
  chmodSync(ledger, 0o755);
  mkdirSync(join(root, "friction"), { recursive: true });
  writeFileSync(join(root, "friction", "directions.md"), "x");
  process.env.FRICTION_WIKI = join(root, "friction");
  process.env.FRICTION_LEDGER_BIN = ledger;
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  daily({ on: (e: string, cb: (event: unknown, ctx: unknown) => unknown) => void (handlers[e] = cb), registerTool: () => {}, registerCommand: () => {}, registerEntryRenderer: () => {} } as never);
  handlers.session_start({}, ctxFor("sess-1"));
  const options = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, { ui: undefined });
  const s = options.sections;
  const total = (s.daily_run_state ?? "").length + (s.standing_directions ?? "").length + (s.system_map ?? "").length;
  assert.ok(s.daily_run_state && s.system_map, "run state and map are set");
  assert.ok(total <= 9000, `total ${total}`);
  delete process.env.SYSTEM_MAP;
  delete process.env.FRICTION_WIKI;
  delete process.env.FRICTION_LEDGER_BIN;
  cleanup(root);
});

test("system map: before_agent_start sets the section, and never throws without one", () => {
  const { root, file } = mapSandbox();
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  daily({ on: (e: string, cb: (event: unknown, ctx: unknown) => unknown) => void (handlers[e] = cb), registerTool: () => {}, registerCommand: () => {}, registerEntryRenderer: () => {} } as never);
  writeFileSync(file, "- run-day: the daily plan\n");
  const options = { sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: options }, { ui: undefined });
  assert.match(options.sections.system_map, /- run-day:/);
  rmSync(file);
  const next = { sections: {} as Record<string, string> };
  assert.doesNotThrow(() => handlers.before_agent_start({ systemPromptOptions: next }, { ui: undefined }));
  assert.equal(next.sections.system_map, undefined);
  rmSync(root, { recursive: true, force: true });
  delete process.env.SYSTEM_MAP;
});

/** A `decide` on PATH that records its argv, one line per call. */
function fakeDecide(root: string) {
  const bin = join(root, "bin");
  const log = join(root, "decide.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "decide"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`);
  chmodSync(join(bin, "decide"), 0o755);
  return { bin, log };
}

/** Every handler the extension registers per event; `fire` runs them all, as pi would. */
function loadHandlers() {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  daily({ on: (event: string, cb: (e: unknown, c: unknown) => unknown) => (handlers[event] ??= []).push(cb), registerTool: () => {}, registerCommand: () => {}, registerEntryRenderer: () => {} } as never);
  return (event: string) => handlers[event]?.forEach((cb) => cb({}, { ui: undefined }));
}

async function waitForLines(path: string, n: number) {
  for (let i = 0; i < 100 && !(existsSync(path) && readFileSync(path, "utf8").trim().split("\n").length >= n); i++) await new Promise((r) => setTimeout(r, 20));
}

test("agent_start and agent_end tell the deck working and idle", async () => {
  const { root } = sandbox();
  const { bin, log } = fakeDecide(root);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const fire = loadHandlers();
    fire("agent_start");
    await waitForLines(log, 1);
    fire("agent_end");
    await waitForLines(log, 2);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      `session-state --pid ${process.pid} working`,
      `session-state --pid ${process.pid} idle`,
    ]);
  } finally {
    process.env.PATH = path;
    cleanup(root);
  }
});

test("a PI_SUBAGENT process never reports session state, and a missing decide does not throw", async () => {
  const { root } = sandbox();
  const { bin, log } = fakeDecide(root);
  const path = process.env.PATH;
  try {
    process.env.PATH = `${bin}:${path}`;
    process.env.PI_SUBAGENT = "1";
    const fire = loadHandlers();
    fire("agent_start");
    fire("agent_end");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(log), false);
    delete process.env.PI_SUBAGENT;
    process.env.PATH = join(root, "nowhere");
    const again = loadHandlers();
    assert.doesNotThrow(() => again("agent_start"));
    assert.doesNotThrow(() => again("agent_end"));
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    delete process.env.PI_SUBAGENT;
    process.env.PATH = path;
    cleanup(root);
  }
});

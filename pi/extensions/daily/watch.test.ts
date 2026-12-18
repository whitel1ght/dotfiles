import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { acquireLock, DayWatcher, releaseLock, type Exec, type WatchDeps } from "./watch.ts";

const DAY = "2026-01-01";
const PLAN = [
  "<!-- start-day:start -->",
  "#### Plan",
  "- [/] ecfx-1002 address review [↗][backend!870]",
  "- [ ] ecfx-1003 retry button",
  "<!-- start-day:end -->",
  "",
  "[backend!870]: https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/870",
].join("\n");
const RUN_STATE = `# run-day ${DAY}\nmax_agents: 3\n- ecfx-1003 | class=auto | agent=- | worktree=- | mr=ecfx/ecfx-dashboard!2239 | retries=0 | needs_you=no | owner=main\nnotes:\n`;

const ev = (o: Record<string, unknown>) => JSON.stringify({ project: "ecfx", summary: "s", url: "u", at: "t", ...o });

type Calls = { wakes: string[]; notes: string[]; notices: string[]; frictions: string[]; runs: number; probes: number };

const WORKING = RUN_STATE.replace("agent=-", "agent=a1b2");
const OPEN = { lid: '"AppleClamshellState" = No', systemstate: "Current System Capabilities are: CPU Graphics Audio Network" };
const DARK = { lid: '"AppleClamshellState" = No', systemstate: "Current System Capabilities are: CPU Network" };
const BLIND = { lid: "", systemstate: "" };
type Probe = { lid: string; systemstate: string };

function setup(
  opts: { runState?: boolean; state?: string; changes?: Exec[]; inbox?: string[][]; inboxContents?: Record<string, string>; held?: boolean; probes?: Probe[]; report?: boolean; root?: string; obligations?: string } = {},
) {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "daily-watch-"));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "inbox"), { recursive: true });
  for (const [name, content] of Object.entries(opts.inboxContents ?? {})) {
    writeFileSync(join(stateDir, "inbox", name), content);
  }
  mkdirSync(join(root, "diary"), { recursive: true });
  writeFileSync(join(root, "diary", `${DAY}.md`), PLAN);
  if (opts.report) writeFileSync(join(root, "diary", `${DAY}.md`), `${PLAN}\n<!-- daily-report:start -->\n`);
  if (opts.runState !== false) writeFileSync(join(stateDir, `${DAY}.md`), opts.state ?? RUN_STATE);
  if (opts.obligations !== undefined) writeFileSync(join(stateDir, "obligations.jsonl"), opts.obligations);
  const calls: Calls = { wakes: [], notes: [], notices: [], frictions: [], runs: 0, probes: 0 };
  const changes = [...(opts.changes ?? [])];
  const listings = [...(opts.inbox ?? [])];
  const probes = [...(opts.probes ?? [])];
  const deps: WatchDeps = {
    paths: () => ({
      runState: join(stateDir, `${DAY}.md`),
      diary: join(root, "diary", `${DAY}.md`),
      playbook: join(stateDir, `${DAY}.playbook`),
      slack: join(stateDir, `${DAY}.slack`),
      seen: join(stateDir, `${DAY}.seen`),
      today: DAY,
      obligations: join(stateDir, "obligations.jsonl"),
      obligationsMarker: join(stateDir, `${DAY}.obligations`),
      recheckMarker: join(stateDir, `${DAY}.runstate`),
    }),
    changes: async () => {
      calls.runs += 1;
      return changes.shift() ?? { code: 0, stdout: "", stderr: "" };
    },
    listInbox: () => listings.shift() ?? [],
    readInbox: (name) => {
      try {
        return readFileSync(join(stateDir, "inbox", name), "utf8");
      } catch {
        return "";
      }
    },
    holdsLock: () => opts.held !== false,
    lidAndGraphics: async () => {
      calls.probes += 1;
      return probes.shift() ?? OPEN;
    },
    wake: (t) => calls.wakes.push(t),
    note: (t) => calls.notes.push(t),
    notify: (m) => calls.notices.push(m),
    friction: (kind, msg) => calls.frictions.push(`${kind}: ${msg}`),
  };
  return { root, stateDir, calls, watcher: new DayWatcher(deps) };
}

test("a comment on an MR named only in the agent file wakes the session", async () => {
  const stdout = ev({ kind: "comment", repo: "ecfx-dashboard", mr: 2289, ticket: "ECFX-9", summary: "nit" });
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout, stderr: "" }] });
  mkdirSync(join(root, "diary", ".agent"), { recursive: true });
  writeFileSync(join(root, "diary", ".agent", `${DAY}.md`), `# agent notes ${DAY}\n## ecfx-9\n- mr: dashboard!2289 https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2289\n`);
  await watcher.checkEvents();
  assert.deepEqual(calls.wakes, ["[daily-event] comment | dashboard!2289 | ECFX-9 | t | nit | u"]);
  assert.deepEqual(calls.notes, []);
  rmSync(root, { recursive: true, force: true });
});

test("does nothing while no run is active", async () => {
  const { root, calls, watcher } = setup({ runState: false, changes: [{ code: 0, stdout: ev({ kind: "comment" }), stderr: "" }] });
  await watcher.checkEvents();
  watcher.checkInbox();
  assert.equal(calls.runs, 0);
  assert.deepEqual(calls.wakes, []);
  rmSync(root, { recursive: true });
});

test("a thread event on a plan MR wakes the session with Claude's line", async () => {
  const stdout = ev({ kind: "comment", repo: "ecfx-backend", mr: 870, ticket: "ECFX-1002", summary: "please rename" });
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout, stderr: "" }] });
  await watcher.checkEvents();
  assert.deepEqual(calls.wakes, ["[daily-event] comment | backend!870 | ECFX-1002 | t | please rename | u"]);
  assert.deepEqual(calls.notes, []);
  rmSync(root, { recursive: true });
});

test("an MR known only from the run state counts too", async () => {
  const stdout = ev({ kind: "pipeline_failed", repo: "ecfx-dashboard", mr: 2239, ticket: "ECFX-1003" });
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout, stderr: "" }] });
  await watcher.checkEvents();
  assert.equal(calls.wakes.length, 1);
  assert.match(calls.wakes[0], /^\[daily-event\] pipeline_failed \| dashboard!2239 /);
  rmSync(root, { recursive: true });
});

test("an event on a parked item names its wait and a future check", async () => {
  const state = RUN_STATE.replace("| owner=main", "| owner=main | waiting=approval | check=2026-10-20");
  const stdout = ev({ kind: "comment", repo: "ecfx-dashboard", mr: 2239, ticket: "ECFX-1003" });
  const { root, calls, watcher } = setup({ state, changes: [{ code: 0, stdout, stderr: "" }] });
  await watcher.checkEvents();
  assert.deepEqual(calls.wakes, [
    "[daily-event] comment | dashboard!2239 | ECFX-1003 | t | s | u | waiting on approval | not due until 2026-10-20",
  ]);
  rmSync(root, { recursive: true });
});

test("an event on a parked item whose check is due today names only the reason", async () => {
  const state = RUN_STATE.replace("| owner=main", `| owner=main | waiting=merge | check=${DAY}`);
  const stdout = ev({ kind: "pipeline_failed", repo: "ecfx-dashboard", mr: 2239, ticket: "ECFX-1003" });
  const { root, calls, watcher } = setup({ state, changes: [{ code: 0, stdout, stderr: "" }] });
  await watcher.checkEvents();
  assert.deepEqual(calls.wakes, ["[daily-event] pipeline_failed | dashboard!2239 | ECFX-1003 | t | s | u | waiting on merge"]);
  rmSync(root, { recursive: true });
});

test("other events are added as info without a wake, prompts are joined into one", async () => {
  const stdout = [
    ev({ kind: "approved", repo: "ecfx-backend", mr: 870, ticket: "ECFX-1002" }),
    ev({ kind: "comment", repo: "ecfx-admin", mr: 1, ticket: "ECFX-9" }),
    ev({ kind: "comment", repo: "ecfx-backend", mr: 870, ticket: "ECFX-1002" }),
    ev({ kind: "assigned", ticket: "ECFX-7777" }),
    "not json",
  ].join("\n");
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout, stderr: "" }] });
  await watcher.checkEvents();
  assert.equal(calls.wakes.length, 1);
  assert.equal(calls.wakes[0].split("\n").length, 2, "the plan comment and the new assignment");
  assert.equal(calls.notes.length, 2);
  assert.ok(calls.notes.every((n) => n.startsWith("[daily-event:info] ")));
  rmSync(root, { recursive: true });
});

test("a failing check is reported once, a timeout logged as friction, and recovery said", async () => {
  const fail: Exec = { code: 124, stdout: "", stderr: "changes-since: timed out\nmore" };
  const { root, calls, watcher } = setup({ changes: [fail, { code: 0, stdout: "", stderr: "" }] });
  await watcher.checkEvents();
  await watcher.checkEvents();
  assert.equal(calls.runs, 1);
  assert.equal(calls.notices.length, 1);
  assert.match(calls.notices[0], /changes-since failed \(exit 124\): changes-since: timed out/);
  assert.equal(calls.frictions.length, 1);
  assert.match(calls.frictions[0], /^timeout: /);
  // the backoff skips the retry, so recovery is only reached once it is lifted
  (watcher as unknown as { eventsUntil: number }).eventsUntil = 0;
  await watcher.checkEvents();
  assert.equal(calls.notices.length, 2);
  assert.match(calls.notices[1], /working again/);
  rmSync(root, { recursive: true });
});

test("a skipped catch-up span is surfaced", async () => {
  const stderr = "changes-since: cursor 2026-11-30T13:17:42Z is older than 43200s; skipped 86400s of events";
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout: "", stderr }] });
  await watcher.checkEvents();
  assert.equal(calls.notices.length, 1);
  assert.match(calls.notices[0], /skipped 86400s of events/);
  rmSync(root, { recursive: true });
});

test("a non-timeout failure is noticed but not logged (changes-since logs its own)", async () => {
  const { root, calls, watcher } = setup({ changes: [{ code: 1, stdout: "", stderr: "jira down" }] });
  await watcher.checkEvents();
  assert.equal(calls.notices.length, 1);
  assert.deepEqual(calls.frictions, []);
  rmSync(root, { recursive: true });
});

test("only one event check runs at a time", async () => {
  const { root, calls, watcher } = setup();
  await Promise.all([watcher.checkEvents(), watcher.checkEvents()]);
  assert.equal(calls.runs, 1);
  rmSync(root, { recursive: true });
});

test("new inbox messages wake the session once; other files are ignored", () => {
  const a = "20260101T090000-ecfx-1002-ab12.md";
  const b = "20260101T091500-offplan-cd34.md";
  const { root, calls, watcher } = setup({ inbox: [[a, "notes.txt"], [a], [a, b], []] });
  watcher.checkInbox();
  watcher.checkInbox();
  watcher.checkInbox();
  watcher.checkInbox();
  assert.deepEqual(calls.wakes, [`inbox: 1 new\n\n${a}`, `inbox: 1 new\n\n${b}`]);
  rmSync(root, { recursive: true });
});

test("an inbox wake carries fresh filenames and full content, including frontmatter", () => {
  const a = "20260101T090000-ecfx-1002-ab12.md";
  const b = "20260101T091500-offplan-cd34.md";
  const { root, calls, watcher } = setup({
    inbox: [[a], [a, b]],
    inboxContents: {
      [a]: "---\nkey: ECFX-1002\nkind: done\n---\nFixed the export.",
      [b]: "---\n---\nSecond note.",
    },
  });
  watcher.checkInbox();
  watcher.checkInbox();
  assert.deepEqual(calls.wakes, [
    `inbox: 1 new\n\n${a}\n---\nkey: ECFX-1002\nkind: done\n---\nFixed the export.`,
    `inbox: 1 new\n\n${b}\n---\n---\nSecond note.`,
  ]);
  assert.ok(!calls.wakes[1].includes(a), "the stale message is not repeated");
  assert.ok(calls.wakes[0].includes("key: ECFX-1002"), "frontmatter is kept");
  rmSync(root, { recursive: true });
});

test("the lock lets one session watch and names the holder to the next", () => {
  const root = mkdtempSync(join(tmpdir(), "daily-lock-"));
  const lock = join(root, "watch.lock");
  assert.equal(acquireLock(lock, { pid: process.pid, session: "s1" }), null);
  const refused = acquireLock(lock, { pid: process.pid + 100000, session: "s2" });
  assert.match(refused ?? "", /s1/);
  assert.equal(acquireLock(lock, { pid: process.pid, session: "s1" }), null, "the holder may start again");
  releaseLock(lock, process.pid);
  assert.equal(acquireLock(lock, { pid: process.pid + 100000, session: "s2" }), null);
  rmSync(root, { recursive: true });
});

test("a lock left by a dead process is taken over", () => {
  const root = mkdtempSync(join(tmpdir(), "daily-lock-"));
  const lock = join(root, "watch.lock");
  writeFileSync(lock, JSON.stringify({ pid: 999999, session: "gone" }));
  assert.equal(acquireLock(lock, { pid: process.pid, session: "s1" }), null);
  rmSync(root, { recursive: true });
});

const MIN = 60_000;
const T0 = 1_000_000_000;
const NUDGE = "[daily-wake] woke after 10 min: run the Wake check of /run-day (section 10).";

test("a full wake after a tick gap gives one prompt, with the minutes slept", async () => {
  const { root, watcher } = setup({ state: WORKING });
  assert.equal(await watcher.checkWake(T0), null);
  assert.equal(await watcher.checkWake(T0 + 10 * MIN), NUDGE);
  assert.equal(await watcher.checkWake(T0 + 10 * MIN + 30_000), null);
  rmSync(root, { recursive: true });
});

test("no probe runs while no gap is pending", async () => {
  const { root, calls, watcher } = setup({ state: WORKING });
  await watcher.checkWake(T0);
  await watcher.checkWake(T0 + 30_000);
  assert.equal(calls.probes, 0);
  rmSync(root, { recursive: true });
});

test("a dark wake gives nothing, and the next full-wake probe (after the backoff) nudges", async () => {
  const { root, calls, watcher } = setup({ state: WORKING, probes: [DARK, OPEN] });
  await watcher.checkWake(T0);
  assert.equal(await watcher.checkWake(T0 + 10 * MIN), null);
  assert.equal(await watcher.checkWake(T0 + 10 * MIN + 30_000), null);
  assert.equal(calls.probes, 1);
  assert.equal(await watcher.checkWake(T0 + 15 * MIN), "[daily-wake] woke after 15 min: run the Wake check of /run-day (section 10).");
  rmSync(root, { recursive: true });
});

test("no outstanding work and an empty inbox: no nudge", async () => {
  const { root, watcher } = setup();
  await watcher.checkWake(T0);
  assert.equal(await watcher.checkWake(T0 + 10 * MIN), null);
  rmSync(root, { recursive: true });
});

test("inbox messages alone are enough, and the wake check carries no inbox detail", async () => {
  const msg = "20260101T090000-ecfx-1002-ab12.md";
  const { root, watcher } = setup({
    inbox: [[msg]],
    inboxContents: { [msg]: "---\nkind: done\n---\nSECRET BODY" },
  });
  await watcher.checkWake(T0);
  const nudge = await watcher.checkWake(T0 + 10 * MIN);
  assert.equal(nudge, NUDGE);
  assert.ok(nudge !== null && !nudge.includes(msg) && !nudge.includes("SECRET BODY"));
  rmSync(root, { recursive: true });
});

test("another session's lock, a finished report or no run state: no nudge", async () => {
  for (const o of [{ held: false }, { report: true }, { runState: false }]) {
    const { root, calls, watcher } = setup({ state: WORKING, ...o });
    await watcher.checkWake(T0);
    assert.equal(await watcher.checkWake(T0 + 10 * MIN), null);
    assert.equal(calls.probes, 0);
    rmSync(root, { recursive: true });
  }
});

test("a gap during a time the lock was not held is forgotten", async () => {
  const { root, watcher } = setup({ state: WORKING });
  let held = false;
  (watcher as unknown as { deps: WatchDeps }).deps.holdsLock = () => held;
  await watcher.checkWake(T0);
  assert.equal(await watcher.checkWake(T0 + 10 * MIN), null);
  held = true;
  assert.equal(await watcher.checkWake(T0 + 10 * MIN + 30_000), null);
  rmSync(root, { recursive: true });
});

test("a probe that throws never loses the sleep", async () => {
  const { root, watcher } = setup({ state: WORKING });
  const deps = (watcher as unknown as { deps: WatchDeps }).deps;
  const real = deps.lidAndGraphics;
  deps.lidAndGraphics = async () => {
    throw new Error("boom");
  };
  await watcher.checkWake(T0);
  await assert.rejects(watcher.checkWake(T0 + 10 * MIN));
  deps.lidAndGraphics = real;
  assert.match((await watcher.checkWake(T0 + 10 * MIN + 30_000)) ?? "", /^\[daily-wake\] woke after 11 min/);
  rmSync(root, { recursive: true });
});

test("three blind probes in a row clear the wake with one notice; a known probe resets the count", async () => {
  const { root, calls, watcher } = setup({ state: WORKING, probes: [BLIND, BLIND, OPEN] });
  await watcher.checkWake(T0);
  // two blind probes, then a known one: the count resets and no notice is given
  await watcher.checkWake(T0 + 10 * MIN);
  await watcher.checkWake(T0 + 10 * MIN + 30_000);
  assert.ok((await watcher.checkWake(T0 + 11 * MIN)) !== null);
  assert.deepEqual(calls.notices, []);
  rmSync(root, { recursive: true });

  const b = setup({ state: WORKING, probes: [BLIND, BLIND, BLIND] });
  await b.watcher.checkWake(T0);
  await b.watcher.checkWake(T0 + 10 * MIN);
  await b.watcher.checkWake(T0 + 10 * MIN + 30_000);
  assert.equal(await b.watcher.checkWake(T0 + 11 * MIN), null);
  assert.deepEqual(b.calls.notices, ["daily wake: cannot read lid or display state; no wake nudge for this sleep"]);
  assert.equal(await b.watcher.checkWake(T0 + 12 * MIN), null);
  assert.equal(b.calls.probes, 3, "no more probes once cleared");
  rmSync(b.root, { recursive: true });
});

const BUSY = "[daily-idle] no agent running: run Keep busy of /run-day (section 11).";
const quiet = (o: Partial<{ turnRunning: boolean; userWrote: boolean }> = {}) => ({
  turnRunning: false,
  userWrote: false,
  ...o,
});

test("an idle day with no agent gets one Keep busy prompt per idle stretch", async () => {
  const { root, watcher } = setup();
  assert.equal(watcher.checkBusy(T0, quiet()), null);
  assert.equal(watcher.checkBusy(T0 + 9 * MIN, quiet()), null);
  assert.equal(watcher.checkBusy(T0 + 10 * MIN, quiet()), BUSY);
  assert.equal(watcher.checkBusy(T0 + 30 * MIN, quiet()), null);
  rmSync(root, { recursive: true });
});

const withNewLine = PLAN.replace("<!-- start-day:end -->", "- [ ] figure out the devbox\n<!-- start-day:end -->");
const NEW_LINE = "[daily-plan] 1 new plan line: run Keep busy of /run-day (section 11).";

const H = (h: number, m = 0) => h * 60 + m;

test("the Slack check: from 15:00 every 20 min, once per slot, between turns, recorded in <date>.slack", async () => {
  const { root, stateDir, watcher } = setup();
  assert.equal(watcher.checkSlack(false, H(14, 59)), null);
  assert.equal(watcher.checkSlack(true, H(15)), null);
  assert.equal(watcher.checkSlack(false, H(15)), "[daily-slack] check 1/20: run /slack-check.");
  assert.equal(watcher.checkSlack(false, H(15, 10)), null);
  assert.equal(readFileSync(join(stateDir, `${DAY}.slack`), "utf8"), "slot=0\n");
  assert.equal(watcher.checkSlack(false, H(16, 5)), "[daily-slack] check 4/20: run /slack-check.");
  assert.equal(watcher.checkSlack(false, H(18, 20)), "[daily-slack] check 11/20: run /slack-check.");
  assert.equal(watcher.checkSlack(false, H(21, 20)), "[daily-slack] check 20/20: run /slack-check.");
  assert.equal(watcher.checkSlack(false, H(21, 40)), null);
  rmSync(root, { recursive: true });
});

test("no Slack check outside the watching session, after the daily report, or for a slot a reload already sent", async () => {
  const other = setup({ held: false });
  assert.equal(other.watcher.checkSlack(false, H(15)), null);
  rmSync(other.root, { recursive: true });
  const ended = setup({ report: true });
  assert.equal(ended.watcher.checkSlack(false, H(15)), null);
  rmSync(ended.root, { recursive: true });
  const reloaded = setup();
  writeFileSync(join(reloaded.stateDir, `${DAY}.slack`), "slot=2\n");
  assert.equal(reloaded.watcher.checkSlack(false, H(15, 45)), null);
  rmSync(reloaded.root, { recursive: true });
});

test("a plan line the user added gets one prompt, between turns", async () => {
  const { root, watcher } = setup();
  assert.equal(watcher.checkPlan(false), null);
  writeFileSync(join(root, "diary", `${DAY}.md`), withNewLine);
  assert.equal(watcher.checkPlan(true), null);
  assert.equal(watcher.checkPlan(false), NEW_LINE);
  assert.equal(watcher.checkPlan(false), null);
  rmSync(root, { recursive: true });
});

test("no plan prompt outside the watching session, or after the daily report", async () => {
  for (const opts of [{ held: false }, { report: true }, { runState: false }]) {
    const { root, watcher } = setup(opts);
    const body = opts.report ? `${withNewLine}\n<!-- daily-report:start -->\n` : withNewLine;
    writeFileSync(join(root, "diary", `${DAY}.md`), body);
    assert.equal(watcher.checkPlan(false), null, JSON.stringify(opts));
    rmSync(root, { recursive: true });
  }
});

test("a reload reads back what it already announced instead of saying it again", () => {
  const name = "20260101T090000-ecfx-1002-ab12.md";
  const { root, calls, watcher } = setup({ inbox: [[name], [name]] });
  watcher.checkInbox();
  // the extension reloaded: a new watcher, same state folder, nothing announced to it in memory
  const { watcher: again, calls: reloaded } = setup({ root, inbox: [[name]] });
  assert.equal(calls.wakes.length, 1);
  again.checkInbox();
  assert.deepEqual(reloaded.wakes, []);
  rmSync(root, { recursive: true });
});

test("checkInbox says whether it sent a prompt, so the tick sends one turn at most", async () => {
  const { root, watcher } = setup({ inbox: [["20260101T090000-ECFX-1-abcd.md"], ["20260101T090000-ECFX-1-abcd.md"]] });
  assert.equal(watcher.checkInbox(), true);
  assert.equal(watcher.checkInbox(), false);
  rmSync(root, { recursive: true });
});

test("the user writing does not hold the prompt back", async () => {
  const { root, watcher } = setup();
  assert.equal(watcher.checkBusy(T0, quiet()), null);
  assert.equal(watcher.checkBusy(T0 + 5 * MIN, quiet({ userWrote: true })), null);
  assert.equal(watcher.checkBusy(T0 + 9 * MIN, quiet({ userWrote: true })), null);
  assert.equal(watcher.checkBusy(T0 + 10 * MIN, quiet({ userWrote: true })), BUSY);
  rmSync(root, { recursive: true });
});

test("the user writing starts a new idle stretch, at most one prompt per window", async () => {
  const { root, watcher } = setup();
  assert.equal(watcher.checkBusy(T0, quiet()), null);
  assert.equal(watcher.checkBusy(T0 + 10 * MIN, quiet()), BUSY);
  assert.equal(watcher.checkBusy(T0 + 15 * MIN, quiet({ userWrote: true })), null);
  assert.equal(watcher.checkBusy(T0 + 20 * MIN, quiet()), BUSY);
  rmSync(root, { recursive: true });
});

test("no Keep busy prompt while an agent is outstanding, a turn runs, or outside the watching session", async () => {
  for (const [opts, a] of [
    [{ state: WORKING }, quiet()],
    [{}, quiet({ turnRunning: true })],
    [{ held: false }, quiet()],
    [{ report: true }, quiet()],
    [{ runState: false }, quiet()],
  ] as const) {
    const { root, watcher } = setup(opts);
    assert.equal(watcher.checkBusy(T0, a), null, JSON.stringify(opts));
    assert.equal(watcher.checkBusy(T0 + 60 * MIN, a), null, JSON.stringify(opts));
    rmSync(root, { recursive: true });
  }
});

test("an agent outstanding ends the stretch: idle again later gives a new prompt", async () => {
  const { root, stateDir, watcher } = setup();
  assert.equal(watcher.checkBusy(T0, quiet()), null);
  assert.equal(watcher.checkBusy(T0 + 10 * MIN, quiet()), BUSY);
  writeFileSync(join(stateDir, `${DAY}.md`), WORKING);
  assert.equal(watcher.checkBusy(T0 + 20 * MIN, quiet()), null);
  writeFileSync(join(stateDir, `${DAY}.md`), RUN_STATE);
  assert.equal(watcher.checkBusy(T0 + 29 * MIN, quiet()), null);
  assert.equal(watcher.checkBusy(T0 + 30 * MIN, quiet()), BUSY);
  rmSync(root, { recursive: true });
});

test("the playbook the day was started with is recorded, and a change is reported once", async () => {
  const { root, stateDir, watcher } = setup();
  assert.equal(watcher.checkUpdate("aaaa1111"), false, "nothing recorded yet");
  watcher.recordPlaybook("aaaa1111");
  assert.equal(readFileSync(join(stateDir, `${DAY}.playbook`), "utf8"), "aaaa1111\n");
  assert.equal(watcher.checkUpdate("aaaa1111"), false, "unchanged");
  assert.equal(watcher.checkUpdate("bbbb2222"), true);
  assert.equal(watcher.checkUpdate("bbbb2222"), false, "once until the day is recorded again");
  watcher.recordPlaybook("bbbb2222");
  assert.equal(watcher.checkUpdate("cccc3333"), true);
  rmSync(root, { recursive: true });
});

test("no update outside the watching session or after the daily report", async () => {
  for (const opts of [{ held: false }, { report: true }, { runState: false }]) {
    const { root, stateDir, watcher } = setup(opts);
    writeFileSync(join(stateDir, `${DAY}.playbook`), "aaaa1111\n");
    assert.equal(watcher.checkUpdate("bbbb2222"), false, JSON.stringify(opts));
    rmSync(root, { recursive: true });
  }
});

test("a failing changes-since backs off instead of running every 3 min", async () => {
  const fail = { code: 1, stdout: "", stderr: "boom" };
  const { root, calls, watcher } = setup({ changes: [fail, fail, fail] });
  await watcher.checkEvents();
  assert.equal(calls.runs, 1);
  await watcher.checkEvents();
  await watcher.checkEvents();
  assert.equal(calls.runs, 1);
  rmSync(root, { recursive: true });
});

test("an event matching an open obligation wakes even when its key is not in the plan, with id and action", async () => {
  const obligation = JSON.stringify({
    type: "add",
    id: "O-1",
    key: "ECFX-99",
    action: "follow up with Bob on the approved MR",
    owner: "user",
    trigger: "event:approved:dashboard!55,ECFX-99",
    created: DAY,
  });
  const stdout = ev({ kind: "approved", repo: "ecfx-dashboard", mr: 55, ticket: "ECFX-99", summary: "approved" });
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout, stderr: "" }], obligations: `${obligation}\n` });
  await watcher.checkEvents();
  assert.equal(calls.notes.length, 0);
  assert.equal(calls.wakes.length, 1);
  assert.match(calls.wakes[0], /^\[daily-event\] approved \| dashboard!55 \| ECFX-99 /);
  assert.match(calls.wakes[0], /\[daily-obligation\] O-1 \| key=ECFX-99 .*follow up with Bob on the approved MR/);
  rmSync(root, { recursive: true });
});

test("an event with no matching obligation and outside the plan stays a note", async () => {
  const stdout = ev({ kind: "approved", repo: "ecfx-dashboard", mr: 55, ticket: "ECFX-99" });
  const obligation = JSON.stringify({ type: "add", id: "O-1", key: "ECFX-99", action: "x", owner: "user", trigger: "event:comment:dashboard!55", created: DAY });
  const { root, calls, watcher } = setup({ changes: [{ code: 0, stdout, stderr: "" }], obligations: `${obligation}\n` });
  await watcher.checkEvents();
  assert.equal(calls.wakes.length, 0);
  assert.equal(calls.notes.length, 1);
  rmSync(root, { recursive: true });
});

const DUE = JSON.stringify({ type: "add", id: "O-1", key: "ECFX-1", action: "answer Levi", owner: "main", trigger: "date:2026-01-01", created: "2025-12-31" });

test("a due obligation wakes once per date and writes the marker before waking", () => {
  const { root, stateDir, watcher } = setup({ obligations: `${DUE}\n` });
  const first = watcher.checkObligations(false, DAY);
  assert.match(first ?? "", /^\[daily-obligation\] due\/overdue: O-1 .*answer Levi/);
  assert.equal(readFileSync(join(stateDir, `${DAY}.obligations`), "utf8"), `${DAY}\n`);
  assert.equal(watcher.checkObligations(false, DAY), null);
  assert.equal(watcher.checkObligations(false, "2026-01-02"), null, "the marker is already there in this setup");
  rmSync(root, { recursive: true });
});

test("a check_by due today or overdue wakes, a future one does not", () => {
  const check = (id: string, by: string) =>
    JSON.stringify({ type: "add", id, key: "ECFX-1", action: "wait", owner: "user", trigger: "check: Levi replies", check_by: by, created: "2025-12-31" });
  const past = setup({ obligations: `${check("O-1", "2025-12-31")}\n` });
  assert.match(past.watcher.checkObligations(false, DAY) ?? "", /O-1/);
  rmSync(past.root, { recursive: true });
  const future = setup({ obligations: `${check("O-1", "2026-01-02")}\n` });
  assert.equal(future.watcher.checkObligations(false, DAY), null);
  rmSync(future.root, { recursive: true });
});

test("no obligation wake during a turn, outside the lock, after the report or with no run state", () => {
  for (const opts of [{ held: false }, { report: true }, { runState: false }]) {
    const { root, watcher } = setup({ obligations: `${DUE}\n`, ...opts });
    assert.equal(watcher.checkObligations(false, DAY), null, JSON.stringify(opts));
    rmSync(root, { recursive: true });
  }
  const { root, watcher } = setup({ obligations: `${DUE}\n` });
  assert.equal(watcher.checkObligations(true, DAY), null, "turn running");
  rmSync(root, { recursive: true });
});

const PARKED = `# run-day ${DAY}\nmax_agents: 3\n- ecfx-2 | class=wait | agent=- | waiting=human-response | check=2025-12-31\n- ecfx-1 | class=wait | agent=- | waiting=release | check=${DAY}\n- ecfx-3 | class=wait | agent=- | waiting=decision | check=2026-01-02\n`;

test("due run-state checks wake once per date and write the marker before waking", () => {
  const { root, stateDir, watcher } = setup({ state: PARKED });
  const first = watcher.checkRechecks(false, DAY);
  assert.equal(first, "[daily-recheck] 2 items due for a recheck: ecfx-2 (human-response, 12-31), ecfx-1 (release, 01-01)");
  assert.equal(readFileSync(join(stateDir, `${DAY}.runstate`), "utf8"), `${DAY}\n`);
  assert.equal(watcher.checkRechecks(false, DAY), null);
  rmSync(root, { recursive: true });
});

test("a future check wakes nothing and writes no marker; a read-only day has nothing", () => {
  const future = `# run-day ${DAY}\n- ecfx-3 | class=wait | waiting=decision | check=2026-01-02\n`;
  const { root, stateDir, watcher } = setup({ state: future });
  assert.equal(watcher.checkRechecks(false, DAY), null);
  assert.equal(existsSync(join(stateDir, `${DAY}.runstate`)), false);
  rmSync(root, { recursive: true });
  const empty = setup({ runState: false });
  assert.equal(empty.watcher.checkRechecks(false, DAY), null);
  rmSync(empty.root, { recursive: true });
});

test("no recheck wake during a turn, outside the lock or after the report", () => {
  for (const opts of [{ held: false }, { report: true }]) {
    const { root, watcher } = setup({ state: PARKED, ...opts });
    assert.equal(watcher.checkRechecks(false, DAY), null, JSON.stringify(opts));
    rmSync(root, { recursive: true });
  }
  const { root, watcher } = setup({ state: PARKED });
  assert.equal(watcher.checkRechecks(true, DAY), null, "turn running");
  rmSync(root, { recursive: true });
});

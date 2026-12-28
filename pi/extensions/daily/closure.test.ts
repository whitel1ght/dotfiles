import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reconcileQueue } from "./queue.ts";
import { DayWatcher } from "./watch.ts";
import { planView, planViewText, joinRows, panelGroups } from "./mod/view.ts";
import { parseItems } from "./mod/diary.ts";
import { parseRunState } from "./mod/runstate.ts";
import { v2Defaults } from "./models.ts";
const today = "2026-01-01";
const plan = (...s: string[]) => `<!-- start-day:start -->\n${s.join("\n")}\n<!-- start-day:end -->`;
const row = (key = "ecfx-11") => `- ${key} | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=simple`;
const state = (...rows: string[]) => `# run-day ${today}\nmax_agents: 2\npriority: -\n${(rows.length ? rows : [row()]).join("\n")}`;
const base = { today, diary: plan("- [ ] ECFX-11 fix"), state: state(), provisional: "", approved: true, pool: [v2Defaults.bounded] };

test("every missing/stranded disposition remains actionable; valid waits are not completion", () => {
  for (const r of ["", row().replace("stage=simple", "stage=unknown"), row().replace("needs_you=no", "needs_you=yes"),
    row().replace("class=auto", "class=me"), row().replace("class=auto", "class=wait"),
    row() + " | waiting=human-response", row() + " | waiting=scheduled | check=bad", row() + ` | waiting=scheduled | check=${today}`]) {
    const q = reconcileQueue({ ...base, state: state(r) });
    assert.equal(q.goal.pending, 1, r); assert.equal(q.idle, false);
  }
  for (const suffix of [" | waiting=approval", " | waiting=merge", " | waiting=human-response | check=2026-01-02"]) {
    const q = reconcileQueue({ ...base, state: state(row() + suffix) });
    assert.equal(q.pendingActions.length, 0); assert.equal(q.goal.waiting, 1); assert.equal(q.goal.closed, 0); assert.equal(q.idle, true);
  }
  const evidence = reconcileQueue({ ...base, notes: "## ecfx-11\n- 10:00 done: checked" });
  assert.match(evidence.pendingActions[0].reason, /evidence/);
  const stale = reconcileQueue({ ...base, diary: plan("- [X] ECFX-11 fix"), state: state(row() + ` | waiting=human-response | check=${today}`) });
  assert.equal(stale.due.length, 0); assert.equal(stale.goal.waiting, 0);
  assert.match(stale.pendingActions[0].reason, /closed diary; clear stale/);
  const closedExt = reconcileQueue({ ...base, diary: plan("- [X] ECFX-11 fix"),
    state: state(row().replace("owner=main", "owner=external:ECFX-11") + ` | waiting=merge | check=${today}`) });
  assert.equal(closedExt.due.length, 0); assert.equal(closedExt.goal.closed, 0);
  assert.match(closedExt.pendingActions[0].reason, /closed diary; clear stale/);
  assert.equal(reconcileQueue({ ...base, state: state(row().replace("agent=-", "agent=job")) }).goal.outstanding, 1);
  const untriaged = reconcileQueue({ ...base, state: state("") });
  assert.equal(untriaged.goal.pending, 1); assert.match(untriaged.pendingActions[0].reason, /triage/);
  const blockedMark = reconcileQueue({ ...base, diary: plan("- [!] ECFX-11 fix") });
  assert.equal(blockedMark.goal.pending, 1);
  const ext = reconcileQueue({ ...base, state: state(row().replace("owner=main", "owner=external:ECFX-11")) });
  assert.equal(ext.goal.waiting, 1); assert.equal(ext.goal.pending, 0);
  const paused = reconcileQueue({ ...base, state: state().replace("priority: -", "priority: -\npause: ecfx-11") });
  assert.equal(paused.goal.waiting, 1); assert.equal(paused.goal.pending, 0);
  const locked = reconcileQueue({ ...base, diary: plan("- [ ] ECFX-11 fix", "- [ ] ECFX-12 fix"),
    state: state(row("ecfx-11") + " | waiting=merge", row("ecfx-12")).replace("priority: -", "priority: ecfx-11") });
  assert.equal(locked.goal.waiting, 2); assert.equal(locked.goal.pending, 0);
  const uncertain = reconcileQueue({ ...base,
    reservations: [{ call: "c1", key: "ecfx-11", route: "ticket", revision: "r" }] });
  assert.equal(uncertain.goal.pending, 1); assert.match(uncertain.pendingActions[0].reason, /reservation launch uncertain/);
  assert.equal(uncertain.idle, false);
});

test("existing watcher retries stranded work, deduplicates across reload, stays quiet for valid waits and caps revisions", t => {
  const root = mkdtempSync(join(tmpdir(), "daily-closure-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { today, diary: join(root, "diary"), runState: join(root, "state"), seen: join(root, "seen"), playbook: "", slack: "", recheckMarker: "" };
  writeFileSync(paths.diary, base.diary); writeFileSync(paths.runState, base.state);
  let owner = true; const warnings: string[] = [];
  const make = () => new DayWatcher({ paths: () => paths, v2: () => true, holdsLock: () => owner, listInbox: () => [],
    reconciliation: () => reconcileQueue({ ...base, diary: readFileSync(paths.diary, "utf8"), state: readFileSync(paths.runState, "utf8") }),
    changes: async () => ({ code: 0, stdout: "", stderr: "" }), lidAndGraphics: async () => ({ lid: "", systemstate: "" }),
    wake() {}, note() {}, friction() {}, notify: s => warnings.push(s) });
  let w = make(); const tick = (now: number, turnRunning = false) => w.checkBusy(now, { turnRunning, userWrote: false });
  assert.equal(tick(1, true), null);
  assert.match(tick(1)!, /1\/3/); assert.equal(tick(2), null);
  w = make(); assert.equal(tick(3), null, "reload keeps dedupe");
  assert.match(tick(600001)!, /2\/3/);
  assert.match(tick(1200001)!, /budget exhausted/); assert.equal(tick(1800001), null);
  assert.equal(warnings.length, 1);
  writeFileSync(paths.runState, state(row() + " | waiting=merge")); assert.equal(tick(1800002), null);
  writeFileSync(paths.runState, state());
  for (let i = 0; i < 9; i++) {
    writeFileSync(paths.diary, plan(`- [ ] ECFX-11 changed ${i}`));
    assert.ok(tick(2400001 + i * 600000));
  }
  writeFileSync(paths.diary, plan("- [ ] ECFX-11 changed again")); assert.equal(tick(9000001), null, "12/day across revisions");
  owner = false; assert.equal(tick(10000001), null);
});

test("valid waits stay quiet fresh; stale closed wait reconciles even with saturated work and skips rechecks", t => {
  const root = mkdtempSync(join(tmpdir(), "daily-closure-wait-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { today, diary: join(root, "diary"), runState: join(root, "state"), seen: join(root, "seen"), playbook: "", slack: "", recheckMarker: join(root, "recheck") };
  writeFileSync(paths.diary, base.diary);
  writeFileSync(paths.runState, state(row() + " | waiting=approval"));
  const make = (withReconcile = true) => new DayWatcher({ paths: () => paths, v2: () => true, holdsLock: () => true, listInbox: () => [],
    ...(withReconcile ? { reconciliation: () => reconcileQueue({ ...base, diary: readFileSync(paths.diary, "utf8"), state: readFileSync(paths.runState, "utf8") }) } : {}),
    changes: async () => ({ code: 0, stdout: "", stderr: "" }), lidAndGraphics: async () => ({ lid: "", systemstate: "" }),
    wake() {}, note() {}, friction() {}, notify() {} });
  let w = make();
  assert.equal(w.checkBusy(600_001, { turnRunning: false, userWrote: false }), null, "observable wait stays quiet");
  writeFileSync(paths.runState, state(row() + " | waiting=human-response | check=2026-01-02"));
  assert.equal(w.checkBusy(1_200_001, { turnRunning: false, userWrote: false }), null, "future dated wait stays quiet");
  // Closed diary row with a stale wait wakes even while the work slot is saturated, but is not a recheck.
  const saturated = state(row().replace("agent=-", "agent=job") + ` | waiting=human-response | check=${today}`)
    .replace("max_agents: 2", "max_agents: 1");
  writeFileSync(paths.diary, plan("- [X] ECFX-11 fix"));
  writeFileSync(paths.runState, saturated);
  w = make();
  assert.match(w.checkBusy(2_000_001, { turnRunning: false, userWrote: false }) || "", /Plan reconciliation .*closed diary/);
  assert.equal(w.checkRechecks(false, today), null, "closed diary stale wait is reconciled, not rechecked");
  writeFileSync(paths.diary, base.diary);
  writeFileSync(paths.runState, state(row() + ` | waiting=scheduled | check=${today}`));
  assert.match(w.checkRechecks(false, today) || "", /due for a recheck/);
});

test("Waiting projection preserves verbatim parents, IDs, children and relative source order; clear wait restores group", () => {
  const md = plan("**First**", "- [ ] ECFX-11 user's exact text <!-- p1 -->", "  - [ ] Child A", "    details stay", "- [ ] ready <!-- p2 -->",
    "**Today**", "- [/] response <!-- p3 -->", "  - [!] Child B", "- [X] closed <!-- p4 -->");
  const runs = parseRunState(state([row() + " | waiting=merge", row("p2"), row("p3") + " | waiting=human-response | check=2026-01-02",
    row("p4") + " | waiting=merge"].join("\n")));
  const source = parseItems(md).map(i => i.line);
  const view = planView(md, runs);
  assert.deepEqual(view.map(v => v.line), source);
  assert.deepEqual(view[0].children, ["  - [ ] Child A", "    details stay"]);
  const text = planViewText(md, runs);
  assert.ok(text.indexOf("ready") < text.indexOf("**Waiting**"));
  assert.ok(text.indexOf("user's exact text") < text.indexOf("response"));
  assert.match(text, /<!-- p1 -->\n  - \[ \] Child A\n    details stay\n  Waiting: merge; next: merge event/);
  assert.match(text, /human-response; next: check 2026-01-02/);
  assert.equal(planView(md, runs.map(r => ({ ...r, waiting: "", check: "" })))[0].group, "First");
  assert.equal(planView(md, runs)[3].reason, "", "closed diary ignores stale wait");
  const panel = panelGroups(joinRows(parseItems(md), runs, []));
  assert.equal(panel.at(-1)?.group, "Waiting");
  assert.match(panel.at(-1)!.rows[0].text, /<!-- p1 -->\n  - \[ \] Child A/);
  const externalUser = plan("**Today**", "- [ ] ECFX-11 side <!-- p5 -->", "  - [ ] child", "- [ ] ECFX-12 ask <!-- p6 -->");
  const extRuns = parseRunState(state(row().replace("owner=main", "owner=external:ECFX-11") + "\n" +
    row("ecfx-12").replace("needs_you=no", "needs_you=yes")));
  const extView = planViewText(externalUser, extRuns);
  assert.match(extView, /\*\*Waiting\*\*\n- \[ \] ECFX-11 side <!-- p5 -->\n  - \[ \] child\n  Waiting: external:ECFX-11; next: handoff inbox/);
  assert.match(extView, /ECFX-12 ask <!-- p6 -->\n  Waiting: user action; next: user decision/);
  // Identical parent lines keep their own children and order.
  const duplicate = plan("- [ ] same", "  - [ ] one", "- [ ] same", "  - [ ] two");
  assert.deepEqual(planView(duplicate, []).map(v => v.children), [["  - [ ] one"], ["  - [ ] two"]]);
  // Non-item plan prose survives both plain and Waiting projections.
  const prose = plan("#### Plan", "**Meetings:**", "- sync notes stay", "**Today**", "- [ ] ECFX-11 wait", "- [ ] ECFX-12 act");
  const waitingRun = parseRunState(state(row() + " | waiting=merge"));
  const viewText = planViewText(prose, waitingRun);
  assert.match(viewText, /#### Plan\n\*\*Meetings:\*\*\n- sync notes stay/);
  assert.match(viewText, /- \[ \] ECFX-12 act\n\n\*\*Waiting\*\*\n- \[ \] ECFX-11 wait/);
});

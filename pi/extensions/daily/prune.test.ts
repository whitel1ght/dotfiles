import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pruneDayState } from "./prune.ts";

const DAY = 86_400_000;

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "daily-prune-"));
  for (const dir of ["scratch/qa-20261015", "scratch/fresh", "briefs", "tmp", "design", "parked", "inbox/done/2026-10-15", "inbox/done/2026-12-14", "decisions/done"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "briefs/x.md"), "x");
  writeFileSync(join(root, "card-1.txt"), "x");
  writeFileSync(join(root, "2026-09-01.seen"), "i x\n");
  writeFileSync(join(root, "2026-12-14.seen"), "i x\n");
  writeFileSync(join(root, "2026-09-01.obligations"), "2026-09-01\n");
  writeFileSync(join(root, "2026-12-14.obligations"), "2026-12-14\n");
  writeFileSync(join(root, "2026-09-01.runstate"), "2026-09-01\n");
  writeFileSync(join(root, "2026-12-14.runstate"), "2026-12-14\n");
  writeFileSync(join(root, "2026-12-14.reply-watched"), "x");
  writeFileSync(join(root, "2026-12-14.md"), "# run-day 2026-12-14\n");
  writeFileSync(join(root, "inbox/done/2026-10-15/a.md"), "x");
  writeFileSync(join(root, "inbox/done/2026-12-14/b.md"), "x");
  writeFileSync(join(root, "decisions/done/D-1.md"), "x");
  return root;
}

test("working state past its window goes, the day's own state stays", () => {
  const root = sandbox();
  const now = Date.now();
  const old = new Date(now - 10 * DAY);
  const ancient = new Date(now - 40 * DAY);
  const fresh = new Date(now - DAY);
  for (const p of ["scratch/qa-20261015", "briefs/x.md", "card-1.txt", "2026-12-14.reply-watched"]) {
    utimesSync(join(root, p), old, old);
  }
  for (const p of ["inbox/done/2026-10-15/a.md", "inbox/done/2026-10-15", "2026-09-01.seen", "2026-09-01.obligations", "2026-09-01.runstate"]) {
    utimesSync(join(root, p), ancient, ancient);
  }
  for (const p of ["scratch/fresh", "inbox/done/2026-12-14/b.md", "decisions/done/D-1.md", "2026-12-14.md"]) {
    utimesSync(join(root, p), fresh, fresh);
  }
  const gone = pruneDayState(root, now);
  assert.equal(gone, 8);
  assert.equal(existsSync(join(root, "scratch/qa-20261015")), false);
  assert.equal(existsSync(join(root, "briefs")), true, "the folder stays, only its old entries go");
  assert.equal(existsSync(join(root, "card-1.txt")), false);
  assert.equal(existsSync(join(root, "2026-12-14.reply-watched")), false);
  assert.equal(existsSync(join(root, "scratch/fresh")), true);
  assert.equal(existsSync(join(root, "inbox/done/2026-10-15")), false);
  assert.equal(existsSync(join(root, "inbox/done/2026-12-14/b.md")), true);
  assert.equal(existsSync(join(root, "decisions/done/D-1.md")), true, "the deck's archive is not ours to prune");
  assert.equal(existsSync(join(root, "2026-12-14.md")), true, "run states are kept; end-day archives them");
  assert.equal(existsSync(join(root, "2026-09-01.seen")), false);
  assert.equal(existsSync(join(root, "2026-12-14.seen")), true, "yesterday's announcement list may still be read");
  assert.equal(existsSync(join(root, "2026-09-01.obligations")), false, "old obligation markers are pruned");
  assert.equal(existsSync(join(root, "2026-12-14.obligations")), true);
  assert.equal(existsSync(join(root, "2026-09-01.runstate")), false, "old recheck markers are pruned");
  assert.equal(existsSync(join(root, "2026-12-14.runstate")), true);
  rmSync(root, { recursive: true });
});

test("a missing state dir is not an error", () => {
  assert.equal(pruneDayState(join(tmpdir(), "daily-prune-none-here")), 0);
});

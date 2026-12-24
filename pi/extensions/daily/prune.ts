// Retention for the day's working state: none of it is authoritative, and none of it was ever
// pruned — on 2026-12-15 the state folder held 1.1 GB of abandoned QA scratch and 238 briefs no
// code writes or reads. Run once per session start; a path still in use elsewhere is only skipped.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** Folders under the state dir that only the day they were written for reads. */
const WORKING = ["scratch", "briefs", "tmp", "design", "parked"];
const WORKING_DAYS = 3;
/** Processed inbox messages, one dated folder per day. */
const ARCHIVE_DAYS = 30;
/** Loose files at the top of the state dir that nothing reads back. */
const LOOSE = /^(card-.*\.txt|.*\.reply-watched)$/;
/** One per day, read only on that day. */
const DATED = /^\d{4}-\d{2}-\d{2}\.(seen|playbook|pi-playbook|pi-mode|pi-resume|slack|agents|owner|obligations|runstate)$/;

const DAY_MS = 86_400_000;

function olderThan(path: string, cutoff: number): boolean {
  try {
    return statSync(path).mtimeMs < cutoff;
  } catch {
    return false;
  }
}

function sweep(dir: string, cutoff: number): number {
  let gone = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!olderThan(path, cutoff)) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      gone += 1;
    } catch {
      // open in another process: the next start takes it
    }
  }
  return gone;
}

/** Delete working state past its window; returns how many paths went. */
export function pruneDayState(stateDir: string, now = Date.now()): number {
  let gone = 0;
  for (const dir of WORKING) {
    const at = join(stateDir, dir);
    if (existsSync(at)) gone += sweep(at, now - WORKING_DAYS * DAY_MS);
  }
  const archive = join(stateDir, "inbox", "done");
  if (existsSync(archive)) gone += sweep(archive, now - ARCHIVE_DAYS * DAY_MS);
  if (!existsSync(stateDir)) return gone;
  for (const name of readdirSync(stateDir)) {
    const path = join(stateDir, name);
    if (LOOSE.test(name) && olderThan(path, now - WORKING_DAYS * DAY_MS)) {
      rmSync(path, { force: true });
      gone += 1;
    } else if (DATED.test(name) && olderThan(path, now - ARCHIVE_DAYS * DAY_MS)) {
      rmSync(path, { force: true });
      gone += 1;
    }
  }
  return gone;
}

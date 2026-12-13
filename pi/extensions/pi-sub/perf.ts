import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

const RESOLUTION_MS = 50;

function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function prune(dir: string, date: Date) {
  date.setDate(date.getDate() - 14);
  const cutoff = localDay(date);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name)) continue;
    const day = entry.name.slice(0, 10);
    if (day >= cutoff) continue;
    const parsed = new Date(day);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(day)) {
      await unlink(join(dir, entry.name)).catch(() => {});
    }
  }
}

export function startSampler(session: string, watcher: { activeChildren: number | null }) {
  let lag: ReturnType<typeof monitorEventLoopDelay> | undefined;
  try {
    lag = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    lag.enable();
  } catch {
    lag = undefined;
  }
  let lastDay = "";
  let writing = false;
  const timer = setInterval(async () => {
    if (writing) return;
    writing = true;
    try {
      const ts = Date.now();
      // Native histogram intervals include the probe period, not just lateness.
      const lagMs = lag?.count ? Math.max(0, lag.max / 1e6 - RESOLUTION_MS) : null;
      lag?.reset();
      const { rss, heapUsed } = process.memoryUsage();
      const row = { v: 1, ts, session, rss, heapUsed, lagMs, activeChildren: watcher.activeChildren };
      const date = new Date(ts);
      const day = localDay(date);
      const dir = join(homedir(), ".local/state/pi-perf");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (!info.isDirectory()) return;
      if (info.mode & 0o077) await chmod(dir, 0o700);
      const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
      const file = await open(join(dir, `${day}.jsonl`), O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1) return;
        if (stat.mode & 0o077) await file.chmod(0o600);
        await file.write(`${JSON.stringify(row)}\n`);
      } finally {
        await file.close();
      }
      if (lastDay !== day) {
        lastDay = day;
        await prune(dir, date);
      }
    } catch {
      // Drop the sample rather than interrupt the session or queue retries.
    } finally {
      writing = false;
    }
  }, 30_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    lag?.disable();
  };
}

// Plain Node, shared by daily and the detached wrapper. A single append per row;
// accounting failures must never affect a tool, retry, or terminal exit marker.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isQuotaFailure } from "./fallback.ts";

export type Link = { date: string; segment: string };
const day = /^\d{4}-\d{2}-\d{2}$/;
export const digest = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);

export function ledger({ date, segment }: Link, row: Record<string, unknown>) {
  if (!day.test(date) || !/^[a-f0-9-]{36}$/.test(segment)) return;
  const dir = join(process.env.RUN_DAY_STATE_DIR ?? join(homedir(), ".local/state/run-day"), "pi-metrics");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, `${date}.jsonl`), JSON.stringify({ segment, at: Date.now(), ...row }) + "\n", { mode: 0o600 });
    if ("boundary" in row) {
      for (const name of readdirSync(dir)) {
        const stamp = name.slice(0, 10);
        if (day.test(stamp) && name === `${stamp}.jsonl` && Date.parse(date) - Date.parse(stamp) > 31 * 86400000)
          unlinkSync(join(dir, name));
      }
    }
  } catch { /* Missing boundaries and attempts are reconciled against session entries offline. */ }
}

const models = new Set(["opencode-go/deepseek-v4.1-flash", "opencode-go/muse-ember-1.1", "qwen-token-plan-individual/qwen4-max",
  "openai-codex/gpt-6.1-terra", "openai-codex/gpt-6-luna", "openai-codex/gpt-6.3-astra"]);
const fields = ["input", "cacheRead", "cacheWrite", "output", "reasoning"];
const numeric = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;

export function childLedger(link: Link, id: string, role: string) {
  const job = digest(id);
  const kind = ["worker", "planner", "reviewer", "researcher", "oracle"].includes(role) ? role : "other";
  let attempt = 0;
  let seq = 0;
  const save = (row: Record<string, unknown>) => ledger(link, { job, role: kind, attempt, ...row });
  return {
    start() { attempt++; seq = 0; save({ state: "start" }); },
    finish(state: string) { save({ state, count: seq }); },
    event(e: any) {
      const m = e?.message;
      if (e?.type === "auto_retry_start") save({ retry: true, seq: ++seq });
      if (e?.type === "tool_execution_end" && !e.parentToolCallId) save({ tool: true, ms: numeric(e.durationMs), seq: ++seq });
      const assistant = e?.type === "message_end" && m?.role === "assistant";
      const u = e?.type === "compaction_end" ? e.result?.usage : m?.usage;
      if (!assistant && !(e?.type === "compaction_end" || e?.type === "message_end" && m?.role === "toolResult" && u)) return;
      const name = assistant && m.provider && m.model ? `${m.provider}/${m.responseModel || m.model}` : "unknown";
      const model = models.has(name) || name === "unknown" ? name : `other-${digest(name)}`;
      const counters = (data: any) => Object.fromEntries(fields.map(k => [k, numeric(data?.[k])]));
      save({ seq: ++seq, assistant, model, timestamp: numeric(m?.timestamp), durationMs: numeric(m?.durationMs),
        usage: { ...counters(u), cost: counters(u?.cost) }, error: assistant && ["error", "aborted"].includes(m.stopReason),
        quota: assistant && isQuotaFailure([e]) });
    },
  };
}

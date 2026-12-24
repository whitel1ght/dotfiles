import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { digest, ledger } from "../pi-sub/ledger.ts";
import { loadUsage, type UsageDeps } from "../usage/src/usage.ts";
import type { RunSegmentEvent } from "./mode.ts";

const providers = ["opencode", "qwen", "openai"];
const outcomes = new Set(["wake", "suppressed", "dispatch", "stale", "verified", "rework", "correction", "handoff", "consult", "adopted", "rejected"]);

// Collect the passive allowance endpoints only. Never invoke Claude's -p collector.
export async function snapshot(deps?: UsageDeps) {
  const readings = new Map<string, { at: number; windows: { label: string; used: number; reset?: number }[] }>();
  const signal = AbortSignal.timeout(5000);
  const load = loadUsage(deps ?? { fetch: (url, init) => fetch(url, { ...init, signal }) }, section => {
    const windows = section.bars.filter(b => /^(5-hour|Weekly|Daily|Monthly)$/.test(b.label) && b.usedPercent >= 0)
      .map(b => ({ label: b.label, used: b.usedPercent, reset: b.resetMs }));
    readings.set(section.id, { at: Date.now(), windows });
  }, providers);
  await Promise.race([load, new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))]);
  return providers.map(provider => ({ provider, ...readings.get(provider) }));
}

export function registerAccounting(pi: ExtensionAPI, collect = snapshot) {
  let active: RunSegmentEvent | undefined;
  let pending = Promise.resolve();
  const timers = new Map<number, NodeJS.Timeout>();
  const armed = new Set<number>(); // resets already scheduled for `active`; survives a fired timer
  const clear = () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    armed.clear();
  };
  // Serialize every snapshot/boundary write on one chain so a slow capture for an
  // old segment can never land after the next segment's boundary row.
  const enqueue = (task: () => Promise<void>) => { pending = pending.then(task).catch(() => {}); return pending; };
  async function capture(event: RunSegmentEvent, phase: string) {
    const samples = await collect().catch(() => []);
    ledger(event, { phase, samples });
    if (active !== event) return;
    for (const sample of samples) for (const { reset } of sample.windows ?? []) {
      if (!reset || armed.has(reset)) continue;
      armed.add(reset);
      const delay = reset - Date.now();
      if (delay < 1000 || delay > 86400000) continue;
      const timer = setTimeout(() => {
        timers.delete(reset); // fired: clear the entry before capturing
        enqueue(async () => {
          await capture(event, "pre-reset");
          if (active !== event) return;
          const post = setTimeout(() => {
            timers.delete(reset);
            enqueue(() => capture(event, "post-reset"));
          }, Math.max(0, reset + 2000 - Date.now()));
          post.unref?.();
          timers.set(reset, post);
        });
      }, Math.max(0, delay - 30000)).unref();
      timers.set(reset, timer);
    }
  }
  const segment = pi.events?.on?.("daily:segment", data => {
    const event = data as RunSegmentEvent;
    clear();
    active = undefined;
    if (event?.mode !== "v2") return;
    if (event.action !== "end") active = event;
    enqueue(async () => {
      ledger(event, { boundary: event.action, owner: digest(event.session), rollback: event.reason === "rollback" });
      await capture(event, event.action);
    });
  });
  const outcome = pi.events?.on?.("daily:outcome", data => {
    const event = data as { segment: string; kind: string };
    if (active && event?.segment === active.segment && outcomes.has(event.kind))
      ledger(active, { outcome: event.kind, id: randomUUID() });
  });
  pi.on("after_provider_response", e => {
    if (active && e.status >= 400) ledger(active, { httpError: true, limited: e.status === 429 });
  });
  pi.on("ui_prompt_start", () => { if (active) ledger(active, { wait: "start" }); });
  pi.on("ui_prompt_end", () => { if (active) ledger(active, { wait: "end" }); });
  pi.on("tool_execution_end", e => {
    if (active && !e.parentToolCallId) ledger(active, { tool: true, ms: e.durationMs, human: e.toolName === "mcp__decisions__wait_for_answer" });
  });
  pi.on("message_end", e => {
    if (active && e.message.role === "assistant") ledger(active, { response: true });
  });
  // The event bus is synchronous but doesn't await promises. Gate only the
  // lifecycle boundary, not the stream, and never fail a day on usage errors.
  return Object.assign(() => pending, {
    shutdown() {
      clear();
      if (active) ledger(active, { boundary: "pause" });
      active = undefined;
      segment?.();
      outcome?.();
    },
  });
}

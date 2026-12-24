import { readFileSync } from "node:fs";
import { liveModels, type ModelCtx } from "../session-models/index.ts";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Level = typeof levels[number];
export type DailyModels = {
  orchestrator: string; worker: string; complex: string; bounded: string; planner: string;
  workerThinking: Level; complexThinking: Level; boundedThinking: Level; routineThinking: Level; importantThinking: Level;
};
export const defaults: DailyModels = {
  orchestrator: "qwen-token-plan-individual/qwen4-max", worker: "openai-codex/gpt-6.1-terra",
  complex: "openai-codex/gpt-6.1-terra", bounded: "openai-codex/gpt-6-luna", planner: "qwen-token-plan-individual/qwen4-max",
  workerThinking: "high", complexThinking: "max", boundedThinking: "high", routineThinking: "low", importantThinking: "high",
};
export const v2Defaults: DailyModels = {
  orchestrator: "opencode-go/deepseek-v4.1-flash", worker: "opencode-go/muse-ember-1.1",
  complex: "opencode-go/muse-ember-1.1", bounded: "opencode-go/deepseek-v4.1-flash", planner: "qwen-token-plan-individual/qwen4-max",
  workerThinking: "high", complexThinking: "high", boundedThinking: "high", routineThinking: "low", importantThinking: "high",
};

export function loadDailyModels(path: string, fallback: DailyModels = defaults): DailyModels {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...fallback };
    throw new Error(`daily models ${path}: ${String(e)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`daily models ${path}: expected an object`);
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!Object.hasOwn(defaults, key)) throw new Error(`daily models ${path}: unknown field ${key}`);
  const config = { ...fallback, ...raw } as DailyModels;
  if (!Object.hasOwn(raw, "complex")) config.complex = config.worker;
  for (const key of ["orchestrator", "worker", "bounded", "complex", "planner"] as const) {
    if (typeof config[key] !== "string" || !/^[^\s/:]+\/[^\s:]+$/.test(config[key])) throw new Error(`daily models ${path}: ${key} must be provider/id without a thinking suffix`);
  }
  for (const key of ["workerThinking", "complexThinking", "boundedThinking", "routineThinking", "importantThinking"] as const) {
    if (!levels.includes(config[key])) throw new Error(`daily models ${path}: invalid ${key}`);
  }
  return config;
}

export type DispatchModels = { worker?: string; complex?: string; bounded?: string };
export function resolveModels(config: DailyModels, pool: string[]): DispatchModels {
  const pick = (preferred: string) =>
    [...new Set([preferred, config.worker, config.complex, config.bounded])].find(id => pool.includes(id));
  return { worker: pick(config.worker), complex: pick(config.complex), bounded: pick(config.bounded) };
}

export function workerInstructions(config: DailyModels, ctx: ModelCtx): string {
  const pool = liveModels(ctx);
  const { worker, complex, bounded } = resolveModels(config, pool);
  if (!worker || !complex || !bounded) return "Neither configured daily worker is in the live subagent model pool. Dispatch nothing; tell the user to repair the pool.";
  const missing = [worker, complex, bounded].some((m, i) => m !== [config.worker, config.complex, config.bounded][i])
    ? "One or more configured daily worker models are unavailable; tell the user and use the available fallback shown. " : "";
  return `${missing}Daily dispatch: implementation ${worker}:${config.workerThinking}; complex work, approach and retry ${complex}:${config.complexThinking}; bounded work, review rounds and children ${bounded}:${config.boundedThinking}. Retry failed work on ${complex}:${config.complexThinking}. Use only these IDs if still in the live subagent_models list. The existing quota retry is unchanged.`;
}

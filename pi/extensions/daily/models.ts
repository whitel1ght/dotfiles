import { readFileSync } from "node:fs";
import { liveModels, type ModelCtx } from "../session-models/index.ts";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Level = typeof levels[number];
export type DailyModels = { orchestrator: string; worker: string; bounded: string; workerThinking: Level; complexThinking: Level; boundedThinking: Level; routineThinking: Level; importantThinking: Level };
export const defaults: DailyModels = {
  orchestrator: "qwen-token-plan-individual/qwen4-max", worker: "openai-codex/gpt-6.1-terra", bounded: "openai-codex/gpt-6-luna",
  workerThinking: "high", complexThinking: "max", boundedThinking: "high", routineThinking: "low", importantThinking: "high",
};

export const v2Models: DailyModels = {
  orchestrator: "opencode-go/deepseek-v4.1-flash", worker: "opencode-go/muse-ember-1.1", bounded: "opencode-go/deepseek-v4.1-flash",
  workerThinking: "high", complexThinking: "high", boundedThinking: "high", routineThinking: "low", importantThinking: "high",
};
export const v2Planner = "qwen-token-plan-individual/qwen4-max";

export function loadDailyModels(path: string): DailyModels {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    throw new Error(`daily models ${path}: ${String(e)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`daily models ${path}: expected an object`);
  const config = { ...defaults, ...value } as DailyModels;
  for (const key of Object.keys(value)) if (!(key in defaults)) throw new Error(`daily models ${path}: unknown field ${key}`);
  for (const key of ["orchestrator", "worker", "bounded"] as const) {
    if (typeof config[key] !== "string" || !/^[^\s/:]+\/[^\s:]+$/.test(config[key])) throw new Error(`daily models ${path}: ${key} must be provider/id without a thinking suffix`);
  }
  for (const key of ["workerThinking", "complexThinking", "boundedThinking", "routineThinking", "importantThinking"] as const) {
    if (!levels.includes(config[key])) throw new Error(`daily models ${path}: invalid ${key}`);
  }
  return config;
}

export function workerInstructions(config: DailyModels, ctx: ModelCtx): string {
  const pool = liveModels(ctx);
  const worker = pool.includes(config.worker) ? config.worker : pool.includes(config.bounded) ? config.bounded : undefined;
  const bounded = pool.includes(config.bounded) ? config.bounded : worker;
  if (!worker || !bounded) return "Neither configured daily worker is in the live subagent model pool. Dispatch nothing; tell the user to repair the pool.";
  const missing = worker !== config.worker || bounded !== config.bounded ? "One configured daily worker is unavailable; tell the user and use the available one for both. " : "";
  return `${missing}Daily dispatch: implementation ${worker}:${config.workerThinking}; complex work and approach ${worker}:${config.complexThinking}; bounded work and review rounds ${bounded}:${config.boundedThinking}. Retry failed work on the same model with :${config.complexThinking}. Use only these IDs if still in the live subagent_models list. The existing quota retry is unchanged.`;
}

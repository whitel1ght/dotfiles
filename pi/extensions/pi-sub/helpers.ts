// Pure helpers for the tool layer (index.ts): parameter schemas, ordinals,
// result tails, and the small state operations the tools perform. Kept apart
// from the entry point so index.ts stays wiring-only.

import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

import type { TSchema } from "typebox";

import { listAgents, owned, readMeta, stateDir, writeMeta, type Meta } from "./state.ts";

export type SubagentParams = {
  role: string;
  model: string;
  task: string;
  cwd?: string;
  skills?: string[];
  with?: string[];
  label?: string;
  idle_minutes?: number;
  max_minutes?: number;
};

export type IdParams = { id: string };
export type ResultParams = { id: string; lines?: number; full?: boolean; acknowledge?: boolean };
export type AdoptParams = { id?: string; from?: string };

/**
 * Parameter schemas as plain JSON-schema objects — the same JSON that
 * typebox's Type.Object emits, which pi round-trips into tool declarations
 * and validates with its own typebox copy. Built by hand because the
 * `typebox` bare specifier only resolves inside pi's extension loader, not
 * under plain `node --test`.
 */
export const str = (description: string) => ({ type: "string", description });
export const num = (description: string) => ({ type: "number", description });
export const bool = (description: string) => ({ type: "boolean", description });
export const strArr = (description: string) => ({ type: "array", items: { type: "string" }, description });
export const obj = (properties: Record<string, unknown>, required: string[]): TSchema =>
  ({ type: "object", properties, required }) as TSchema;

export const agentFolder = (id: string) => join(stateDir(), id);

/** Agents in started_at order (tie-break id): the one ordinal-scheme order. */
export function byStartedAt<T extends { started_at: string; id: string }>(a: T, b: T): number {
  return a.started_at === b.started_at ? a.id.localeCompare(b.id) : a.started_at.localeCompare(b.started_at);
}

/** #N of an agent among its owner's agents, in started_at order, 1-based. */
export function ordinalOf(session: string, id: string): number {
  const rank = owned(listAgents(), session)
    .sort(byStartedAt)
    .findIndex((m) => m.id === id);
  if (rank === -1) throw new Error(`pi-sub: agent ${id} is not owned by this session`);
  return rank + 1;
}

/** The last `lines` lines of a text, ignoring one trailing newline. */
export function tailLines(text: string, lines: number): string {
  const all = text.split("\n");
  if (all.length > 0 && all[all.length - 1] === "") all.pop();
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}

/** How much of events.jsonl a reader takes: the newest records are the ones that matter. */
const EVENTS_TAIL_BYTES = 256 * 1024;

/**
 * The newest events.jsonl records of an agent, or [] when there are none yet.
 * Reads only the last EVENTS_TAIL_BYTES rather than the whole file (which can
 * reach tens of megabytes, on every subagent_result call): a tail read starts
 * mid-record, so that partial first line is dropped. The wrapper also appends
 * mid-record, so a partial (or otherwise bad) last line is expected: only that
 * line is skipped, the rest are kept.
 */
export function readEvents(id: string): object[] {
  let raw: string;
  let from = 0;
  try {
    const fd = openSync(join(agentFolder(id), "events.jsonl"), "r");
    try {
      const size = fstatSync(fd).size;
      from = Math.max(0, size - EVENTS_TAIL_BYTES);
      const buf = Buffer.alloc(size - from);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, from + got);
        if (n === 0) break;
        got += n;
      }
      raw = buf.subarray(0, got).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  // The byte offset cut a record in half; its remainder parses as nothing.
  if (from > 0) {
    const nl = raw.indexOf("\n");
    raw = nl === -1 ? "" : raw.slice(nl + 1);
  }
  const events: object[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line) as object);
    } catch {
      // Unparseable line: skip only this one.
    }
  }
  return events;
}

/** The text of a file in an agent dir, or undefined when it is not there yet. */
export function readFileOrNull(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The agent's meta, or a tool error naming the folder we looked in. */
export function requireAgent(id: string): Meta {
  try {
    return readMeta(id);
  } catch {
    throw new Error(`pi-sub: unknown agent "${id}" (no folder ${agentFolder(id)})`);
  }
}

/** Move an agent to this session: rewrite the owner in its meta. */
export function reown(m: Meta, session: string): Meta {
  const next = { ...m, owner_session: session, owner_pid: process.pid };
  writeMeta(next);
  return next;
}

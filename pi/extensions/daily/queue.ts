import { createHash } from "node:crypto";
import { itemKey, parseAgent } from "./mod/agentfile.ts";
import { extractBlock, mrKeysOf, parseItems, ticketKey } from "./mod/diary.ts";
import { parseRunState } from "./mod/runstate.ts";
import { recheckDue } from "./mod/waits.ts";
import { REPORT_MARK } from "./mod/warm.ts";
import { resolveModels, v2Defaults, type DailyModels } from "./models.ts";

export type Route = "ticket" | "approach" | "review" | "round" | "child";
export type Reservation = { call: string; key: string; route: Route; revision: string; id?: string; recorded?: boolean; rework?: boolean };
export type QueueInput = {
  today: string; diary: string; state: string; provisional: string; notes?: string;
  mode?: "v1" | "v2"; observedPlan?: string;
  reservations?: Reservation[]; running?: { id: string; label: string }[]; finished?: string[];
  approved: boolean; pool: string[]; gates?: string[]; approaches?: Record<string, string>; models?: DailyModels;
};
type Candidate = {
  key: string; route: Route; label: string; role: "worker" | "researcher"; model: string | undefined;
  revision: string; blocked: string; reason: string; actionBlock: string; aliases: string[]; run: Row | undefined; text: string;
  closed: boolean;
};
export type Queue = ReturnType<typeof reconcileQueue>;

export function closedRunKeys(diary: string, runs: readonly { key: string; cls: string }[] = []): Set<string> {
  const keys = new Set<string>();
  for (const item of parseItems(diary)) {
    if (" /!".includes(item.marker)) continue;
    const ticket = ticketKey(item.text);
    const [mr] = mrKeysOf(item.line);
    const reviewKey = mr ? mr.replaceAll("-", "").replace("!", "-").toLowerCase() : "";
    const review = !ticket || /^review\b/i.test(item.text) || runs.some(r => r.key === reviewKey && r.cls === "review");
    for (const key of [ticket, itemKey(item), review ? reviewKey : "", review ? mr : ""])
      if (key) keys.add(key.toLowerCase());
  }
  return keys;
}

const routes: readonly Route[] = ["ticket", "approach", "review", "round", "child"];
export function validReservation(value: unknown): value is Reservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const h = value as Record<string, unknown>;
  return typeof h.call === "string" && /^[\w/:.-]+$/.test(h.call) && typeof h.key === "string" && !!h.key &&
    routes.includes(h.route as Route) && typeof h.revision === "string" && !!h.revision &&
    (h.id === undefined || typeof h.id === "string" && /^[\w-]+$/.test(h.id)) &&
    (h.recorded === undefined || typeof h.recorded === "boolean") &&
    (h.rework === undefined || typeof h.rework === "boolean");
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const keyPattern = /^[a-z][a-z0-9_-]*$/;
const validDate = (value: string) => {
  if (!/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};
const waits = new Set(["approval", "merge", "pipeline", "release", "decision", "external-session", "human-response", "scheduled"]);
const observableWaits = new Set(["approval", "merge", "pipeline"]);
const knownFields = new Set(["class", "agent", "round", "worktree", "mr", "retries", "needs_you", "owner", "waiting", "check", "stage", "sha"]);

// Shared parsers intentionally ignore unknown/malformed fields and default absent ones. Validate the
// original row too: a damaged owner, id, field or duplicate row must not become an empty slot.
function rows(text: string) {
  const parsed = text.split("\n").filter(line => line.startsWith("- ")).map(line => {
    const [run] = parseRunState(line);
    const parts = line.split(" | ").slice(1);
    const fields: Record<string, string> = {};
    let syntax = true;
    for (const part of parts) {
      const i = part.indexOf("=");
      if (i <= 0) { syntax = false; break; }
      const key = part.slice(0, i), value = part.slice(i + 1);
      if (!/^[a-z_]+$/.test(key) || !knownFields.has(key) || key in fields || !value || /[|\r\n]/.test(value)) {
        syntax = false;
        break;
      }
      fields[key] = value;
    }
    const valid = !!run && syntax && keyPattern.test(run.key) && /^(main|external:[\w-]+)$/.test(fields.owner ?? "") &&
      /^(yes|no)$/.test(fields.needs_you ?? "") && /^[\w-]+$/.test(fields.agent ?? "") && /^[\w-]+$/.test(fields.round ?? "") &&
      (fields.retries === undefined || /^\d+$/.test(fields.retries));
    return {
      ...run,
      valid,
      stage: fields.stage === "-" ? undefined : fields.stage,
      sha: fields.sha === "-" ? undefined : fields.sha,
    };
  });
  const keys = text.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2).split(" | ")[0].trim().toLowerCase());
  const malformed = text.split("\n").some(line => (/^\s+-\s/.test(line) || /^\s*-\s/.test(line) && !line.startsWith("- ")) && line.includes("|"));
  const duplicateKey = new Set(keys).size !== keys.length;
  return { parsed, malformed, duplicateKey };
}
type Row = ReturnType<typeof rows>["parsed"][number];

function routeFor(run: Row | undefined): Route {
  if (run?.cls === "review") return "review";
  if (run?.stage === "approach" || run?.stage === "round" || run?.stage === "child") return run.stage;
  return "ticket";
}

function dispatchRole(route: Route, run: Row | undefined): "worker" | "complex" | "bounded" {
  if (route === "approach" || run?.stage === "retry" || (run?.retries ?? 0) > 0) return "complex";
  if (["review", "round", "child"].includes(route)) return "bounded";
  return "worker";
}

function childrenOf(block: string, line: string): string {
  const lines = block.split("\n");
  const start = lines.indexOf(line);
  if (start < 0) return "";
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const next = lines[i];
    if (next.trim() === "") continue;
    if (/^[ \t]/.test(next)) { out.push(next); continue; }
    break;
  }
  return out.join("\n").trimEnd();
}
const openChild = (children: string) => /^[ \t]+- \[(?: |\/|!)\](?: |$)/m.test(children);
const actionableChild = (children: string) => /^[ \t]+- \[ \](?: |$)/m.test(children);

function stageBlock(run: Row, route: Route, started: boolean, children: string, gates?: string[]) {
  if (run.cls === "steps" && route !== "child") return "check children";
  if (run.cls !== "steps" && openChild(children) && route !== "child") return "check children";
  if (!["auto", "review", "steps"].includes(run.cls)) return run.cls || "class unknown";
  if (route === "child" && (run.cls !== "steps" || !actionableChild(children))) return "check open child";
  if (route === "approach" && run.cls !== "auto") return "class auto required";
  if (route === "round" && !run.mrs.length) return "missing round MR";
  if (route === "review" && (run.stage !== "review" || run.mrs.length !== 1 || !gates?.includes(run.mrs[0]) || !/^[a-f0-9]{40}$/.test(run.sha ?? "")))
    return "review-gate + SHA required";
  if (route === "ticket" && !["simple", "approved", "retry"].includes(run.stage ?? "")) return "classify simple or approach";
  if (route === "ticket" && started && run.stage === "simple") return "already started";
  return "";
}

/** No I/O. Both the preview and the last preflight use the entire current plan. */
export function reconcileQueue(input: QueueInput) {
  const { today, diary, state, provisional, pool } = input;
  const models = input.models ?? v2Defaults;
  const block = extractBlock(diary);
  const items = parseItems(diary);
  const notes = parseAgent(input.notes ?? "");
  const stateRows = rows(state), preRows = rows(provisional);
  const runs = stateRows.parsed, pre = preRows.parsed;
  const all = [...runs, ...pre];
  const external = new Set(all.filter(r => r.owner?.startsWith("external:")).flatMap(r => [r.key, r.owner.slice(9).toLowerCase()]));
  const header = (name: string) => {
    const re = new RegExp(`^[ \\t]*${name}:`, "i");
    const lines = state.split("\n").filter(l => re.test(l));
    return lines.length === 1 ? lines[0].replace(re, "").trim().toLowerCase() : "";
  };
  const capRaw = header("max_agents");
  const cap = /^\d+$/.test(capRaw) ? Number(capRaw) : NaN;
  const pauseRaw = /^[ \t]*pause:/im.test(state) ? header("pause") : "-";
  const paused = pauseRaw === "-" ? [] : pauseRaw.split(",").map(k => k.trim());
  const priorityRaw = header("priority");
  const priority = priorityRaw === "-" ? [] : priorityRaw.split(",").map(k => k.trim());
  const plan = items.map(item => {
    const ticket = ticketKey(item.text);
    const mrs = mrKeysOf(item.line);
    const [mr] = mrs;
    const reviewKey = mr ? mr.replaceAll("-", "").replace("!", "-").toLowerCase() : "";
    const review = !ticket || /^review\b/i.test(item.text) || runs.some(r => r.key === reviewKey && r.cls === "review");
    const aliases = [...new Set([ticket, itemKey(item), review ? reviewKey : "", review ? mr : ""].filter(Boolean))];
    const matches = runs.filter(r => aliases.includes(r.key));
    const key = matches[0]?.key || aliases[0] || `#${item.index + 1}`;
    return { item, aliases, key, matches, open: " /!".includes(item.marker) };
  });
  const locked = priority.some(k => plan.some(p => p.open && p.aliases.includes(k)));
  const ids = all.flatMap(r => [r.agent, r.round]).filter(Boolean);
  const occupied = new Set<string>([...ids, ...(input.running ?? []).flatMap(r => r.id ? [r.id] : [])]);
  const reservations: Reservation[] = [];
  let reservationError = false;
  const calls = new Set<string>();
  for (const hold of input.reservations ?? []) {
    if (!validReservation(hold) || calls.has(hold.call)) { reservationError = true; continue; }
    calls.add(hold.call);
    const slot = hold.route === "round" ? "round" : "agent";
    const recorded = !!hold.id && runs.some(r => r.key === hold.key && r[slot] === hold.id);
    // Never infer completion from an absent job or from an ID not yet written.
    if (!recorded && hold.recorded && hold.id && input.finished?.includes(hold.id)) continue;
    reservations.push(recorded ? { ...hold, recorded: true } : hold);
    occupied.add(hold.id || `call:${hold.call}`);
  }
  const free = Number.isSafeInteger(cap) ? Math.max(0, cap - occupied.size) : 0;
  let error = "";
  const stateHeader = state.split("\n")[0];
  const priorityValid = (priorityRaw === "-" || priority.length > 0) && priority.every(k => keyPattern.test(k));
  if (!block || !items.length || diary.includes(REPORT_MARK) ||
    diary.split("<!-- start-day:start -->").length !== 2 || diary.split("<!-- start-day:end -->").length !== 2)
    error = "missing, ambiguous or finished plan";
  else if (!state || !input.approved || /^triage[=:]/m.test(state)) error = "triage/go-ahead required";
  else if (stateHeader !== `# run-day ${today}` || !Number.isSafeInteger(cap) || cap < 1 ||
    !priorityValid || priority.some(k => !plan.some(p => p.aliases.includes(k)))) error = "check date, max_agents or priority";
  else if (pauseRaw !== "all" && paused.some(k => !keyPattern.test(k) || !plan.some(p => p.aliases.includes(k))))
    error = "check pause header";
  else if (stateRows.malformed || preRows.malformed || stateRows.duplicateKey || preRows.duplicateKey ||
    !stateRows.parsed.every(r => r.valid) || !preRows.parsed.every(r => r.valid) ||
    pre.some(r => !r.owner.startsWith("external:")) || provisional && !pre.length ||
    new Set(ids).size !== ids.length || reservationError) error = "reconcile malformed state or duplicate IDs";
  const closedKeys = closedRunKeys(diary, runs);
  const due = recheckDue(runs.filter(r => r.valid && !closedKeys.has(r.key)), today);
  let unclassified = false;
  const candidates: Candidate[] = plan.map(({ item, aliases, key, matches, open }) => {
    const [run] = matches;
    const route = input.mode === "v1" && run?.cls === "steps" ? "child" : routeFor(run);
    const role: Candidate["role"] = route === "approach" ? "researcher" : "worker";
    const label = key.toUpperCase() + (route === "approach" ? "-approach" : "");
    const model = resolveModels(models, pool)[dispatchRole(route, run)];
    const children = block ? childrenOf(block, item.line) : "";
    const revision = digest(JSON.stringify([item.text, children, input.approaches?.[key], run?.cls, run?.mrs, run?.sha]));
    const side = aliases.some(k => external.has(k));
    const ambiguous = matches.length > 1 || plan.some(p => p.item !== item && p.aliases.some(k => aliases.includes(k)));
    const reason = side ? (run?.owner === "main" ? "reservation conflict" : "external") : ambiguous ? "ambiguous key" :
      !open ? "closed" : !aliases.length ? "assign pN" : !run ? "triage" : run.owner !== "main" ? "ownership" :
      pauseRaw === "all" || paused.some(k => aliases.includes(k)) || run.waiting === "paused" ? "paused" :
      locked && !priority.some(k => aliases.includes(k)) ? "priority lock" : "";
    const held = reservations.some(h => aliases.includes(h.key));
    const running = input.running?.some(r => aliases.some(k => [k, `${k}-approach`].includes(r.label?.toLowerCase() ?? "")));
    const latest = aliases.map(k => notes.get(k)?.filter(e => e.kind !== "mr").at(-1)?.kind ?? "").filter(Boolean);
    const evidence = latest.some(kind => ["done", "dismissed", "deferred", "blocked", "with-you"].includes(kind));
    const changed = input.observedPlan !== undefined && (!input.observedPlan.split("\n").includes(item.line) ||
      childrenOf(input.observedPlan, item.line) !== children);
    // A decision may itself clear needs_you or waiting=decision. Neither is permission to launch.
    const actionBlock = reason || error || (changed ? "plan changed; read today's full plan and reconcile the brief and pending decisions" :
      item.marker === "!" ? "blocked" : evidence ? "reconcile diary evidence" :
      run.waiting && run.waiting !== "decision" || run.check && run.waiting !== "decision" ? "waiting" : "");
    const parent = /^(?:[a-z]+-\d+\s+)?(?:merge|ship|deploy|release)\b/i.test(item.text);
    let blocked = actionBlock;
    if (blocked === "waiting" || !blocked && (run.waiting || run.check))
      blocked = `waiting ${[run.waiting, run.check].filter(Boolean).join(" ")}`;
    if (!blocked) {
      if (run.agent || run.round || held || running) blocked = "outstanding";
      else if (run.needsYou) blocked = "needs user";
      else if (parent && route !== "child") blocked = "parent only; check release rules";
      else if (input.mode === "v1" && route === "review") blocked = "";
      else if (input.mode === "v1" && route === "ticket" && !run.stage && run.cls === "auto" && !openChild(children)) blocked = "";
      else blocked = stageBlock(run, route, item.marker === "/", children, input.gates);
    }
    if (!blocked && unclassified) blocked = "triage earlier line";
    if (!blocked && !model && input.mode !== "v1") blocked = "no live worker";
    if (open && !side && (!run || ambiguous || blocked === "classify simple or approach")) unclassified = true;
    return { key, route, label, role, model, revision, blocked, reason, actionBlock, aliases, run, text: item.text, closed: !open };
  });
  // Keep busy order: queued items in plan order, then open children in plan order.
  const ordered = candidates.filter(c => !c.blocked).sort((a, b) => Number(a.route === "child") - Number(b.route === "child"));
  const eligible = ordered.slice(0, free);
  const settled = (c: Candidate) => {
    if (["closed", "external", "paused", "priority lock"].includes(c.blocked)) return true;
    if (!c.blocked.startsWith("waiting ") || !c.run || !waits.has(c.run.waiting)) return false;
    const checkOk = c.run.check === "" || validDate(c.run.check);
    if (!checkOk) return false;
    return !due.some(d => d.key === c.key) && (observableWaits.has(c.run.waiting) || c.run.check !== "");
  };
  const idle = !error && !due.length && !occupied.size && !openChild(block ?? "") && candidates.every(c => c.reason !== "reservation conflict" && settled(c));
  const holdFor = (c: Candidate) => reservations.find(h => !h.recorded &&
    (h.key.toLowerCase() === c.key.toLowerCase() || c.aliases.some(k => k.toLowerCase() === h.key.toLowerCase())));
  const dispositions = candidates.map(c => {
    if (c.closed) {
      if (c.run?.waiting || c.run?.check)
        return { key: c.key, kind: "reconcile", reason: "closed diary; clear stale waiting/check (do not reopen)" };
      const closedHold = holdFor(c);
      if (closedHold) return { key: c.key, kind: "reconcile", reason: `reservation ${closedHold.id || "launch uncertain"}; reconcile, do not retry` };
      return { key: c.key, kind: "closed", reason: "closed" };
    }
    const hold = holdFor(c);
    if (hold) return { key: c.key, kind: "reconcile", reason: `reservation ${hold.id || "launch uncertain"}; reconcile, do not retry` };
    const kind = c.blocked === "outstanding" ? "outstanding" : settled(c) ? "waiting" : "actionable";
    return { key: c.key, kind, reason: c.blocked || "dispatch next" };
  });
  for (const hold of reservations.filter(h => !h.recorded)) {
    if (dispositions.some(d => d.key.toLowerCase() === hold.key.toLowerCase())) continue;
    dispositions.push({ key: hold.key, kind: "reconcile", reason: `reservation ${hold.id || "launch uncertain"}; reconcile, do not retry` });
  }
  const pendingActions = dispositions.filter(d => d.kind === "actionable" || d.kind === "reconcile");
  const goal = { closed: dispositions.filter(d => d.kind === "closed").length,
    waiting: dispositions.filter(d => d.kind === "waiting").length,
    outstanding: dispositions.filter(d => d.kind === "outstanding").length, pending: pendingActions.length };
  const revision = digest(JSON.stringify([error, dispositions, candidates.map(c => [c.key, c.revision]), free]));
  return { error, candidates, eligible, reservations, due, free, idle: idle && !pendingActions.length, dispositions, pendingActions, goal, revision,
    external: [...external].sort(), occupied: occupied.size, pauseAll: pauseRaw === "all" };
}

export function queueText(q: Queue, dry = false) {
  const lines = q.candidates.map(c => {
    if (["external", "reservation conflict"].includes(c.reason)) return `${c.key}: ${c.reason}`;
    const status = c.blocked || (q.eligible.includes(c) ? "next" : "capacity");
    const brief = dry ? ` · ${c.text.slice(0, 100)} (${c.run?.worktree || "resolve worktree"})` : "";
    return `${c.label}: ${status} · ${c.route} ${c.role} ${c.model ?? "unavailable"}${brief}`;
  });
  const pending = q.reservations.filter(h => !h.recorded).map(h => `Reconcile ${h.key}: ${h.id || "launch uncertain"}; do not retry`);
  const next = q.eligible.map(c => lines[q.candidates.indexOf(c)]);
  const blocked = lines.filter((_, i) => !q.eligible.includes(q.candidates[i]));
  return [`v2 queue: ${q.free} free; ${q.occupied} reserved. ${q.error}`.trimEnd(),
    `Plan: ${q.goal.closed} closed; ${q.goal.outstanding} outstanding; ${q.goal.waiting} waiting (not done); ${q.goal.pending} need action/reconciliation.`,
    ...q.pendingActions.map(d => `Action ${d.key}: ${d.reason}`), ...pending,
    ...(dry ? lines : [...next, ...blocked.slice(0, 6)])].join("\n");
}

export function resultCurrent(q: Queue, id: string) {
  if (typeof id !== "string" || !/^[\w-]+$/.test(id) || q.error) return false;
  const hold = q.reservations.find(h => h.id === id);
  return q.candidates.some(c => !c.actionBlock && c.run && !c.run.needsYou && !c.run.waiting && (c.run.agent === id || c.run.round === id) &&
    (!hold || hold.key === c.key && hold.revision === c.revision && c.run[hold.route === "round" ? "round" : "agent"] === id));
}

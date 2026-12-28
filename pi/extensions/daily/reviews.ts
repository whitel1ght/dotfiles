import { loadRole } from "../pi-sub/roles.ts";
import type { Queue } from "./queue.ts";

// review-local's largest panel; independent of max_agents (including unread results).
export const REVIEW_CAP = 7;
const roles = new Set([
  "reviewer", "invent-simplify-reviewer", "prod-readiness", "security-compliance-reviewer", "regression-reviewer",
  "java-micronaut-dev", "aws-cloud-architect", "duplo-infra-specialist", "git-gitlab-expert",
  "gradle-jib-deployer", "jreleaser-maven-expert", "java-clean-code-purist", "vue-expert",
  "vuetify-expert", "typescript-expert", "styling-expert", "frontend-architect", "flask-expert",
  "sqlalchemy-expert", "jinja-ui-expert", "pytest-expert", "python-architect", "accessibility-expert", "ux-expert",
]);
export type Review = {
  call: string; label: string; role: string; targets: { key: string; revision: string }[];
  at?: string; id?: string; consumed?: boolean;
};
export function validReviews(value: unknown): value is Review[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  const ids = new Set<string>(), calls = new Set<string>(), labels = new Set<string>();
  return value.every(r => {
    if (!r || typeof r.call !== "string" || !/^[\w/:.-]+$/.test(r.call) || calls.has(r.call) ||
      typeof r.label !== "string" || !/^review:[\w+-]+:[\w-]+$/.test(r.label) || !roles.has(r.role) ||
      !Array.isArray(r.targets) || !r.targets.length || !r.targets.every((t: any) =>
        typeof t.key === "string" && /^[\w-]+$/.test(t.key) && typeof t.revision === "string" && /^[a-f0-9]{64}$/.test(t.revision)) ||
      new Set(r.targets.map((t: { key: string }) => t.key)).size !== r.targets.length ||
      !r.consumed && labels.has(r.label) ||
      r.consumed !== undefined && typeof r.consumed !== "boolean" ||
      r.at !== undefined && (typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at))) ||
      r.id !== undefined && (typeof r.id !== "string" || !/^[\w-]+$/.test(r.id) || ids.has(r.id))) return false;
    calls.add(r.call); if (r.id) ids.add(r.id); if (!r.consumed) labels.add(r.label);
    return true;
  }) && value.filter(r => !r.consumed).length <= REVIEW_CAP;
}

const reviewNonBlocking = new Set(["", "blocked", "reconcile diary evidence", "waiting"]);

export function reviewCurrent(q: Queue, r: Review): boolean {
  return !q.error && !q.pauseAll && !r.consumed && r.targets.every(t => {
    const c = q.candidates.find(c => c.key === t.key);
    return c && !c.reason && reviewNonBlocking.has(c.actionBlock) && c.run?.owner === "main" && !c.run.needsYou && c.revision === t.revision;
  });
}

export function reserveReview(q: Queue, reviews: Review[], call: string, input: { label?: string; role?: string; model?: string; with?: unknown }, pool: string[]): Review {
  const match = /^review:([\w-]+(?:\+[\w-]+)*):([\w-]+)$/.exec(input.label?.toLowerCase() ?? "");
  if (!match) throw new Error("Review label must be review:<plan-key[+plan-key]>:<lens>; use the exact review-local specialist role");
  if (!input.role || !roles.has(input.role)) throw new Error("Use an existing review-local specialist role, never a worker substitute");
  const role = loadRole(input.role);
  if (role.writeCapable || !role.body.trim()) throw new Error("Review role must have read-only tools and its own instructions");
  if (input.with !== undefined && (!Array.isArray(input.with) || input.with.length)) throw new Error("Review lane uses the agent file's tools without extra capabilities");
  if (!pool.includes(String(input.model ?? "").replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "")))
    throw new Error("Review model must be in the live selected pool");
  if (!call || reviews.some(r => r.call === call || !r.consumed && r.label === match[0]))
    throw new Error("Duplicate review call or lens; reconcile its existing ID");
  if (reviews.filter(r => !r.consumed).length >= REVIEW_CAP) throw new Error(`Review lane full (${REVIEW_CAP}); read completed reviews first`);
  if (reviews.length >= 100) throw new Error("Review day limit (100); no automatic retry");
  const keys = match[1].split("+");
  if (new Set(keys).size !== keys.length) throw new Error("Duplicate review target");
  const targets = keys.map(key => {
    const c = q.candidates.find(c => c.aliases.some(alias => alias.toLowerCase() === key));
    if (!c) throw new Error(`Review target ${key} is not on today's plan`);
    return { key: c.key, revision: c.revision };
  });
  if (new Set(targets.map(t => t.key)).size !== targets.length) throw new Error("Duplicate review target");
  const r = { call, label: match[0], role: input.role, targets, at: new Date().toISOString() };
  if (!reviewCurrent(q, r)) throw new Error("Review target blocked: reconcile ownership, pause, priority, plan revision and planner gates");
  return r;
}

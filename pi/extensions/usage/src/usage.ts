import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface UsageBar {
  label: string;
  usedPercent: number;
  resetMs?: number;
  detail: string;
}

export interface ProviderSection {
  id: string;
  name: string;
  meta?: string;
  bars: UsageBar[];
  error?: string;
}

export type RunCommand = (cmd: string, args: string[]) => Promise<string>;

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface UsageDeps {
  run: RunCommand;
  fetch: FetchLike;
  now: () => number;
}

const defaultRun: RunCommand = async (cmd, args) => {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
    return String(stdout).trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(stderr || message);
  }
};

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

const defaultDeps: UsageDeps = { run: defaultRun, fetch: defaultFetch, now: () => Date.now() };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function milliseconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

export function formatPercent(used: number): string {
  const clamped = Math.max(0, used);
  return Number.isInteger(clamped) ? `${clamped}%` : `${clamped.toFixed(1)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatReset(resetMs: number, nowMs: number): string {
  const delta = resetMs - nowMs;
  if (delta <= 0) return "resets now";
  if (delta < 60_000) return `resets in ${Math.ceil(delta / 1000)}s`;
  if (delta < 3_600_000) return `resets in ${Math.ceil(delta / 60_000)}m`;
  if (delta < 86_400_000) {
    const minutes = Math.floor((delta % 3_600_000) / 60_000);
    return `resets in ${Math.floor(delta / 3_600_000)}h ${minutes}m`;
  }
  if (delta <= 7 * 86_400_000) {
    const hours = Math.floor((delta % 86_400_000) / 3_600_000);
    return `resets in ${Math.floor(delta / 86_400_000)}d ${hours}h`;
  }
  const date = new Date(resetMs);
  const now = new Date(nowMs);
  const year = date.getUTCFullYear() === now.getUTCFullYear() ? "" : `, ${date.getUTCFullYear()}`;
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `resets ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}${year}, ${hh}:${mm} UTC`;
}

export function windowLabel(seconds: number | undefined, fallback: string): string {
  if (!seconds) return fallback;
  if (seconds === 18_000) return "5-hour";
  if (seconds === 86_400) return "Daily";
  if (seconds === 604_800) return "Weekly";
  if (seconds % 86_400 === 0) return `${seconds / 86_400}-day`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}-hour`;
  return `${Math.round(seconds / 60)}-minute`;
}

function barDetail(used: number, resetMs: number | undefined, nowMs: number): string {
  const parts = [`${formatPercent(used)} used`];
  if (resetMs !== undefined) parts.push(formatReset(resetMs, nowMs));
  return parts.join(" · ");
}

function jwtClaims(token: string): Record<string, unknown> | undefined {
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function openAiAccountId(token: string): string | undefined {
  const claims = jwtClaims(token);
  if (!claims) return undefined;
  const auth = isObject(claims["https://api.openai.com/auth"]) ? claims["https://api.openai.com/auth"] : undefined;
  return str(auth?.chatgpt_account_id) ?? str(claims.chatgpt_account_id);
}

async function getJson(fetchFn: FetchLike, url: string, headers: Record<string, string>, label: string) {
  const response = await fetchFn(url, { headers });
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
  return response.json();
}

export function parseOpenAiUsage(data: unknown, nowMs: number): ProviderSection {
  const rate = isObject(data) && isObject(data.rate_limit) ? data.rate_limit : undefined;
  const bars: UsageBar[] = [];
  const windows: [unknown, string][] = [
    [rate?.primary_window, "5-hour"],
    [rate?.secondary_window, "Weekly"],
  ];
  for (const [raw, fallback] of windows) {
    if (!isObject(raw)) continue;
    const used = num(raw.used_percent);
    if (used === undefined) continue;
    const seconds = num(raw.limit_window_seconds);
    const resetAt = milliseconds(raw.reset_at);
    const after = num(raw.reset_after_seconds);
    const resetMs = resetAt ?? (after === undefined ? undefined : nowMs + after * 1000);
    bars.push({ label: windowLabel(seconds, fallback), resetMs, usedPercent: used, detail: barDetail(used, resetMs, nowMs) });
  }
  const plan = isObject(data) ? str(data.plan_type) : undefined;
  return {
    id: "openai",
    name: "OpenAI",
    meta: plan ? plan[0].toUpperCase() + plan.slice(1) : undefined,
    bars,
  };
}

export function parseOpenCodeUsage(data: unknown, nowMs: number): ProviderSection {
  const usage = isObject(data) && isObject(data.usage) ? data.usage : undefined;
  const bars: UsageBar[] = [];
  for (const [key, label] of [
    ["rolling", "5-hour"],
    ["weekly", "Weekly"],
    ["monthly", "Monthly"],
  ] as const) {
    const entry = usage && isObject(usage[key]) ? usage[key] : undefined;
    const used = num(entry?.percent);
    if (used === undefined) continue;
    const resetMs = milliseconds(entry?.resetsAt ?? entry?.resets_at);
    bars.push({ label, resetMs, usedPercent: used, detail: barDetail(used, resetMs, nowMs) });
  }
  return { id: "opencode", name: "OpenCode Go", bars };
}

export function parseClaudeUsage(data: unknown, _nowMs: number): ProviderSection {
  if (!isObject(data)) throw new Error("claude returned unreadable output");
  if (data.is_error === true) throw new Error("claude returned an error");
  const result = str(data.result);
  if (!result) throw new Error("claude returned no usage");
  const bars: UsageBar[] = [];
  for (const line of result.split(/\r?\n/)) {
    const match = line.match(/^Current (session|week(?: \(([^)]+)\))?):\s*([\d.]+)% used(?:\s*·\s*(.*))?$/);
    if (!match) continue;
    const [, kind, qualifier, percentText, rest] = match;
    const used = Number(percentText);
    if (!Number.isFinite(used)) continue;
    const label =
      kind === "session"
        ? "5-hour"
        : qualifier && qualifier !== "all models"
          ? `Weekly (${qualifier.replace(/\s+only$/i, "")})`
          : "Weekly";
    const reset = rest?.match(/resets\s+([^()]+?)\s*(?:\([^)]*\))?$/)?.[1]?.trim();
    const parts = [`${formatPercent(used)} used`];
    if (reset) parts.push(`resets ${reset}`);
    bars.push({ label, usedPercent: used, detail: parts.join(" · ") });
  }
  if (bars.length === 0) throw new Error("claude returned no usage windows");
  return { id: "claude", name: "Claude Code", bars };
}

export function parseQwenUsage(data: unknown, nowMs: number): ProviderSection {
  const plan = isObject(data) && isObject(data.individual) ? data.individual : undefined;
  if (!plan) throw new Error("no individual token plan");
  const bars: UsageBar[] = [];
  const tiers = Array.isArray(plan.tiers) ? plan.tiers : [];
  for (const raw of tiers) {
    if (!isObject(raw)) continue;
    const used = num(raw.usedPct);
    if (used === undefined) continue;
    const windowType = str(raw.windowType);
    const label = windowType ? windowType[0].toUpperCase() + windowType.slice(1) : "Monthly";
    const resetMs = milliseconds(raw.resetAt);
    bars.push({ label, resetMs, usedPercent: used, detail: barDetail(used, resetMs, nowMs) });
  }
  if (bars.length === 0 && isObject(plan.monthlyCredits)) {
    const used = num(plan.monthlyCredits.usedPct);
    if (used !== undefined) {
      const resetMs = milliseconds(plan.monthlyCredits.resetTime);
      bars.push({ label: "Monthly", resetMs, usedPercent: used, detail: barDetail(used, resetMs, nowMs) });
    }
  }
  const metaParts: string[] = [];
  const tierName = str(plan.name);
  if (tierName) metaParts.push(tierName);
  const status = str(plan.status);
  if (status) metaParts.push(status);
  if (isObject(plan.autoRenew) && plan.autoRenew.enabled === true) metaParts.push("auto-renew");
  return {
    id: "qwen",
    name: "Qwen Token Plan",
    meta: metaParts.length ? metaParts.join(" · ") : undefined,
    bars,
  };
}

async function fetchOpenAi(deps: UsageDeps): Promise<ProviderSection> {
  const token = await deps.run("pi", ["auth", "print-bearer-token", "--provider", "openai-codex", "--min-expiry", "0m"]);
  const accountId = openAiAccountId(token);
  if (!accountId) throw new Error("no ChatGPT account id in token");
  const data = await getJson(
    deps.fetch,
    "https://chatgpt.com/backend-api/wham/usage",
    {
      Authorization: `Bearer ${token}`,
      "ChatGPT-Account-Id": accountId,
      originator: "codex_cli_rs",
      "User-Agent": "codex_cli_rs/0.179.0",
    },
    "OpenAI",
  );
  return parseOpenAiUsage(data, deps.now());
}

async function fetchOpenCode(deps: UsageDeps): Promise<ProviderSection> {
  const key = await deps.run("pi", ["auth", "print-api-key", "--provider", "opencode-go"]);
  const data = await getJson(
    deps.fetch,
    "https://opencode.ai/inference/go/v1/usage",
    { Authorization: `Bearer ${key}`, Accept: "application/json" },
    "OpenCode Go",
  );
  return parseOpenCodeUsage(data, deps.now());
}

async function fetchClaude(deps: UsageDeps): Promise<ProviderSection> {
  const stdout = await deps.run("claude", ["-p", "/usage", "--output-format", "json", "--no-session-persistence"]);
  let data: unknown;
  try {
    data = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("{"))));
  } catch {
    throw new Error("claude returned unreadable output");
  }
  return parseClaudeUsage(data, deps.now());
}

async function fetchQwen(deps: UsageDeps): Promise<ProviderSection> {
  const stdout = await deps.run("qwencloud", ["subscription", "tokenplan", "status", "--edition", "individual", "--format", "json"]);
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error("qwencloud returned unreadable output");
  }
  return parseQwenUsage(data, deps.now());
}

const PROVIDERS: { id: string; name: string; load: (deps: UsageDeps) => Promise<ProviderSection> }[] = [
  { id: "openai", name: "OpenAI", load: fetchOpenAi },
  { id: "opencode", name: "OpenCode Go", load: fetchOpenCode },
  { id: "qwen", name: "Qwen Token Plan", load: fetchQwen },
  { id: "claude", name: "Claude Code", load: fetchClaude },
];

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().split("\n")[0] || "unavailable";
}

export async function loadUsage(
  overrides: Partial<UsageDeps> = {},
  onSection?: (section: ProviderSection) => void,
  only?: readonly string[],
): Promise<ProviderSection[]> {
  const deps = { ...defaultDeps, ...overrides };
  return Promise.all(
    PROVIDERS.filter(provider => !only || only.includes(provider.id)).map(async (provider) => {
      let section: ProviderSection;
      try {
        section = await provider.load(deps);
      } catch (error) {
        section = { id: provider.id, name: provider.name, bars: [], error: errorMessage(error) };
      }
      onSection?.(section);
      return section;
    }),
  );
}

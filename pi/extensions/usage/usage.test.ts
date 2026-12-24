import assert from "node:assert/strict";
import { test } from "node:test";
import { buildHintLine, buildUsageLines, progressParts, type Paint } from "./src/render.ts";
import {
  formatPercent,
  formatReset,
  loadUsage,
  openAiAccountId,
  parseClaudeUsage,
  parseOpenAiUsage,
  parseOpenCodeUsage,
  parseQwenUsage,
  windowLabel,
  type FetchLike,
  type RunCommand,
} from "./src/usage.ts";

const NOW = Date.UTC(2026, 11, 16, 11, 30, 0);
const plain: Paint = { fg: (_token, text) => text, bold: (text) => text };

test("progressParts fills a bar to the requested cell count", () => {
  assert.deepEqual(progressParts(0, 10), { filled: "", empty: "░".repeat(10) });
  assert.deepEqual(progressParts(100, 10), { filled: "█".repeat(10), empty: "" });
  assert.deepEqual(progressParts(50, 10), { filled: "█".repeat(5), empty: "░".repeat(5) });
  const partial = progressParts(13.9, 24);
  assert.equal([...partial.filled].length + [...partial.empty].length, 24);
  assert.equal(partial.filled, "███▍");
  const almost = progressParts(96, 24);
  assert.equal([...almost.filled].length + [...almost.empty].length, 24);
  assert.equal(almost.filled, "█".repeat(23));
});

test("formatPercent and windowLabel", () => {
  assert.equal(formatPercent(9), "9%");
  assert.equal(formatPercent(13.9359), "13.9%");
  assert.equal(formatPercent(96), "96%");
  assert.equal(windowLabel(18_000, "fallback"), "5-hour");
  assert.equal(windowLabel(604_800, "fallback"), "Weekly");
  assert.equal(windowLabel(undefined, "fallback"), "fallback");
  assert.equal(windowLabel(3_600, "fallback"), "1-hour");
});

test("formatReset uses relative units up to a week and UTC dates beyond", () => {
  assert.equal(formatReset(NOW - 1000, NOW), "resets now");
  assert.equal(formatReset(NOW + 45_000, NOW), "resets in 45s");
  assert.equal(formatReset(NOW + 12 * 60_000, NOW), "resets in 12m");
  assert.equal(formatReset(NOW + (2 * 60 + 5) * 60_000, NOW), "resets in 2h 5m");
  assert.equal(formatReset(NOW + (2 * 24 + 21) * 3_600_000, NOW), "resets in 2d 21h");
  assert.equal(formatReset(Date.UTC(2027, 0, 14, 16, 0, 0), NOW), "resets Jan 14, 2027, 16:00 UTC");
});

test("openAiAccountId reads the ChatGPT account claim", () => {
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } }),
  ).toString("base64url");
  assert.equal(openAiAccountId(`header.${payload}.sig`), "acct-123");
  assert.equal(openAiAccountId("not-a-jwt"), undefined);
});

test("parseOpenAiUsage renders both rate-limit windows", () => {
  const resetSeconds = Math.floor((NOW + 12 * 60_000) / 1000);
  const section = parseOpenAiUsage(
    {
      plan_type: "plus",
      rate_limit: {
        primary_window: { used_percent: 96, limit_window_seconds: 18_000, reset_at: resetSeconds },
        secondary_window: { used_percent: 96, limit_window_seconds: 604_800, reset_after_seconds: 248_802 },
      },
    },
    NOW,
  );
  assert.equal(section.meta, "Plus");
  assert.deepEqual(section.bars.map((bar) => bar.label), ["5-hour", "Weekly"]);
  assert.equal(section.bars[0].detail, "96% used · resets in 12m");
  assert.equal(section.bars[1].detail, "96% used · resets in 2d 21h");
  assert.equal(section.bars[0].resetMs, resetSeconds * 1000);
  assert.equal(section.bars[1].resetMs, NOW + 248_802_000, "reset_after_seconds alone still exports a computed reset");
});

test("parseOpenCodeUsage renders rolling, weekly and monthly windows", () => {
  const section = parseOpenCodeUsage(
    {
      usage: {
        rolling: { status: "ok", percent: 10, resetsAt: "2026-12-16T12:23:43.000Z" },
        weekly: { status: "ok", percent: 5, resetsAt: "2026-12-21T00:00:00.000Z" },
        monthly: { status: "ok", percent: 2, resetsAt: "2027-01-15T09:43:48.000Z" },
      },
    },
    NOW,
  );
  assert.deepEqual(section.bars.map((bar) => bar.label), ["5-hour", "Weekly", "Monthly"]);
  assert.equal(section.bars[0].detail, "10% used · resets in 54m");
  assert.equal(section.bars[2].detail, "2% used · resets Jan 15, 2027, 09:43 UTC");
  assert.equal(section.bars[0].resetMs, Date.parse("2026-12-16T12:23:43.000Z"));
  assert.equal(section.bars[2].resetMs, Date.parse("2027-01-15T09:43:48.000Z"));
});

test("parseClaudeUsage reads subscription windows from claude /usage", () => {
  const section = parseClaudeUsage(
    {
      is_error: false,
      local_command: "usage",
      result:
        "You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 22% used · 4h 58m of 5h · resets Dec 16 at 2:40pm (Europe/Minsk)\nCurrent week (all models): 73% used · day 6 of 7 · resets Dec 17 at 7pm (Europe/Minsk)\n\nWhat's contributing to your usage?",
    },
    NOW,
  );
  assert.equal(section.name, "Claude Code");
  assert.deepEqual(section.bars.map((bar) => bar.label), ["5-hour", "Weekly"]);
  assert.equal(section.bars[0].usedPercent, 22);
  assert.equal(section.bars[0].detail, "22% used · resets Dec 16 at 2:40pm");
  assert.equal(section.bars[1].detail, "73% used · resets Dec 17 at 7pm");

  const sonnet = parseClaudeUsage(
    { result: "Current week (Sonnet only): 5% used · resets Dec 17 at 7pm" },
    NOW,
  );
  assert.equal(sonnet.bars[0].label, "Weekly (Sonnet)");
  assert.throws(() => parseClaudeUsage({ is_error: true, result: "nope" }, NOW));
  assert.throws(() => parseClaudeUsage({ result: "nothing here" }, NOW));
});

test("parseQwenUsage renders the active token plan", () => {
  const section = parseQwenUsage(
    {
      individual: {
        status: "active",
        name: "Pro",
        autoRenew: { enabled: true },
        tiers: [{ tier: "pro", windowType: "monthly", usedPct: 14.072, resetAt: "2027-01-14T16:00:00.000Z" }],
      },
    },
    NOW,
  );
  assert.equal(section.meta, "Pro · active · auto-renew");
  assert.equal(section.bars.length, 1);
  assert.equal(section.bars[0].label, "Monthly");
  assert.equal(section.bars[0].detail, "14.1% used · resets Jan 14, 2027, 16:00 UTC");
  assert.equal(section.bars[0].resetMs, Date.parse("2027-01-14T16:00:00.000Z"));
});

test("loadUsage isolates a failing provider", async () => {
  const tokenPayload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }),
  ).toString("base64url");
  const run: RunCommand = async (cmd, args) => {
    if (cmd === "pi" && args.includes("print-bearer-token")) return `h.${tokenPayload}.s`;
    if (cmd === "pi" && args.includes("print-api-key")) return "sk-test";
    if (cmd === "qwencloud") throw new Error("not logged in");
    if (cmd === "claude") {
      return JSON.stringify({
        is_error: false,
        result: "Current session: 22% used · resets Dec 16 at 2:40pm\nCurrent week (all models): 73% used · resets Dec 17 at 7pm",
      });
    }
    throw new Error("unexpected command");
  };
  const fetchFn: FetchLike = async (url) => {
    if (url.includes("wham/usage")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 50, limit_window_seconds: 18_000 } },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ usage: { rolling: { percent: 10, resetsAt: "2026-12-16T12:23:43.000Z" } } }),
    };
  };
  const seen: string[] = [];
  const sections = await loadUsage({ run, fetch: fetchFn, now: () => NOW }, (section) => seen.push(section.id));
  assert.deepEqual(seen.sort(), ["claude", "openai", "opencode", "qwen"]);
  assert.equal(sections.length, 4);
  assert.equal(sections[0].bars[0].usedPercent, 50);
  assert.equal(sections[1].bars[0].usedPercent, 10);
  assert.equal(sections[2].error, "not logged in");
  assert.equal(sections[3].bars[0].usedPercent, 22);
});

test("loadUsage selects providers without launching the others", async () => {
  const commands: string[] = [];
  const sections = await loadUsage({
    now: () => NOW,
    run: async (cmd) => {
      commands.push(cmd);
      return "key";
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ usage: { rolling: { percent: 7 } } }) }),
  }, undefined, ["opencode"]);
  assert.deepEqual(commands, ["pi"]);
  assert.deepEqual(sections.map(s => [s.id, s.bars[0].resetMs, s.bars[0].usedPercent]), [["opencode", undefined, 7]]);
});

test("buildUsageLines lays out provider headers, bars and errors within width", () => {
  const lines = buildUsageLines({
    sections: [
      { id: "openai", name: "OpenAI", meta: "Plus", bars: [{ label: "5-hour", usedPercent: 96, detail: "96% used · resets in 12m" }] },
      { id: "qwen", name: "Qwen Token Plan", bars: [], error: "not logged in" },
    ],
    width: 76,
    paint: plain,
    now: NOW,
    meta: "updated 14:30:00",
    loading: false,
  });
  assert.equal(lines[0], `Provider Usage${" ".repeat(76 - "Provider Usage".length - "updated 14:30:00".length)}updated 14:30:00`);
  assert.ok(lines.some((line) => line.includes("OpenAI · Plus")));
  assert.ok(lines.some((line) => line.includes("5-hour") && line.includes("█") && line.includes("96% used · resets in 12m")));
  assert.ok(lines.some((line) => line.includes("Qwen Token Plan") && !line.includes("error")));
  assert.ok(lines.some((line) => line.includes("! not logged in")));
  for (const line of lines) assert.ok([...line].length <= 76);
  assert.equal(buildHintLine(76, plain), "R Refresh · Esc Close");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { LineBuffer, TerminalReport, activity, finalReport, stats, toActivity } from "./events.ts";

// Fixture captured from a real pi 1.2.0 child run (2026-10-14):
//   cd /tmp && PI_SUBAGENT=1 pi --mode json --no-session --no-extensions \
//     --no-skills --no-context-files --no-prompt-templates --tools read,bash \
//     --provider qwen-token-plan --model qwen3.8-flash \
//     "Run: ls /tmp | head -3, then reply DONE" \
//     > test/fixtures/events.jsonl
const FIXTURE = readFileSync(join(import.meta.dirname, "test", "fixtures", "events.jsonl"), "utf8");

function event(partial: Record<string, unknown>): object {
  return partial;
}

test("skips blank and whitespace-only lines", () => {
  const buffer = new LineBuffer();
  assert.deepEqual(buffer.push("a\n\n  \nb\n"), ["a", "b"]);
});

test("holds an incomplete last line", () => {
  const buffer = new LineBuffer();
  assert.deepEqual(buffer.push('{"type":"message_sta'), []);
  // The record completes once its LF arrives: one line, nothing lost.
  assert.deepEqual(buffer.push('rt"}\n{"type":"next"}\n'), [
    '{"type":"message_start"}',
    '{"type":"next"}',
  ]);
  // A trailing fragment with no LF stays held, neither returned nor dropped.
  assert.deepEqual(buffer.push("no newline"), []);
});

test("flush returns the record still held at end of stream, once", () => {
  const buffer = new LineBuffer();
  assert.deepEqual(buffer.push('{"type":"message_end"}'), []);
  // A child that exits without a final LF must not lose its last record.
  assert.deepEqual(buffer.flush(), ['{"type":"message_end"}']);
  assert.deepEqual(buffer.flush(), []);
  const blank = new LineBuffer();
  blank.push("  ");
  assert.deepEqual(blank.flush(), []);
});

test("splits on LF only (CR kept in text)", () => {
  const buffer = new LineBuffer();
  assert.deepEqual(buffer.push("one\rtwo\r\nthree\r\nlast"), ["one\rtwo\r", "three\r"]);
});

test("tool call becomes one line with short arg", () => {
  const long = `x`.repeat(120);
  const line = toActivity(
    event({ type: "tool_execution_start", toolName: "bash", args: { command: `ls /tmp | ${long}` } }),
  );
  assert.ok(line);
  assert.equal(line.kind, "tool");
  assert.equal(line.text.includes("\n"), false);
  // "bash: " plus at most 60 chars of the command.
  assert.ok(line.text.length <= "bash: ".length + 60);
  assert.ok(line.text.startsWith("bash: ls /tmp"));
  const before = Date.now();
  const at = toActivity(
    event({ type: "tool_execution_start", toolName: "read", args: { path: "/tmp/x" } }),
  )?.at;
  assert.ok(at !== undefined && at >= before && at <= Date.now());
});

test("thinking truncated to 100 chars", () => {
  const delta = "d".repeat(150);
  const line = toActivity(
    event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } }),
  );
  assert.ok(line);
  assert.equal(line.kind, "think");
  assert.equal(line.text.length, 100);
});

test("thinking delta coerced to string", () => {
  const line = toActivity(
    event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: 42 } }),
  );
  assert.ok(line);
  assert.equal(line.kind, "think");
  assert.equal(line.text, "42");
});

test("text deltas collapse to one stream line", () => {
  const lines = activity([
    event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Don" } }),
    event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "e " } }),
    event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "yet." } }),
  ]);
  assert.deepEqual(lines.map((l) => [l.kind, l.text]), [["stream", "Done yet."]]);
});

test("an unfinished turn or tool-only response supersedes earlier text", () => {
  const prior = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "interim" }] } };
  for (const terminal of [
    { type: "message_start", message: { role: "assistant", stopReason: "pending" } },
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] } },
    { type: "agent_settled", aborted: true },
  ]) {
    assert.deepEqual(finalReport([prior, terminal]), { text: "", reason: "interrupted" });
  }
});

test("finalReport uses the terminal assistant message", () => {
  const events = new LineBuffer().push(FIXTURE).map((l) => JSON.parse(l));
  assert.ok(events.length > 0);
  assert.deepEqual(finalReport(events), { text: "DONE" });
});

test("TerminalReport streams the same result as finalReport", () => {
  const events = new LineBuffer().push(FIXTURE).map((l) => JSON.parse(l));
  for (const tail of [
    [],
    [{ type: "turn_start" }],
    [{ type: "agent_settled", aborted: true }],
    [{ type: "message_start", message: { role: "assistant" } }],
    [{ type: "message_end", message: { role: "assistant", stopReason: "error", content: [] } }],
    [{ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] } }],
    [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "  " }] } }],
    [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "later" }] } }],
  ]) {
    const all = [...events, ...tail];
    const tracker = new TerminalReport();
    for (const event of all) tracker.push(event);
    assert.deepEqual(tracker.result(), finalReport(all));
  }
});

test("stats counts tool calls and input tokens", () => {
  const events = new LineBuffer().push(FIXTURE).map((l) => JSON.parse(l));
  const s = stats(events);
  assert.equal(s.toolCalls, 1);
  // 1563 (first turn) + 639 + 1024 cacheRead (second turn) = 3226 total.
  assert.equal(s.tokensIn, 1563 + 639 + 1024);
});

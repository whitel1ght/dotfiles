#!/usr/bin/env node
// Test double for the child `pi` process run.mjs spawns. Echoes its argv as
// JSON events (message_end with assistant text), then exits with FAKE_EXIT
// (default 0). Sleeps FAKE_SLEEP ms first, so tests can race stop-requests
// or signals against a still-running child. Executable so run.mjs can spawn
// it directly (no shell): PI_SUB_PI_BIN=<this file>.

const sleep = Number(process.env.FAKE_SLEEP ?? 0);
if (sleep > 0) await new Promise((resolve) => setTimeout(resolve, sleep));

const argv = process.argv.slice(2);
const echoed = JSON.stringify({ argv, env: { PI_SUBAGENT: process.env.PI_SUBAGENT, PI_SUB_ID: process.env.PI_SUB_ID } });
const modelAt = argv.indexOf("--model");
const model = modelAt >= 0 ? argv[modelAt + 1] : undefined;
const fallbackEmpty = process.env.FAKE_FALLBACK_HEADER_ONLY === "1" && model === "deepseek-v4.1-flash";
if (process.env.FAKE_HEADER_ONLY === "1" || fallbackEmpty) {
  console.log(JSON.stringify({ type: "session", version: 3, id: "test", timestamp: new Date().toISOString(), cwd: process.cwd() }));
  process.exit(0);
}
const quota = Boolean(process.env.FAKE_QUOTA_MODEL && model === process.env.FAKE_QUOTA_MODEL);
// FAKE_DELTAS: a stream of message_update deltas before the final message, so
// tests can check that pure streaming never bloats events.jsonl.
for (let i = 0; !quota && i < Number(process.env.FAKE_DELTAS ?? 0); i++) {
  console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `chunk ${i} ` } }));
}
let events;
if (quota) {
  events = [];
  if (process.env.FAKE_QUOTA_TOOLS === "1") {
    events.push(
      { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "printf SECRET_TOOL_PAYLOAD" } },
      { type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: [{ type: "text", text: "SECRET_TOOL_RESULT" }] }, isError: false },
      { type: "message_end", message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "SECRET_TOOL_RESULT" }], isError: false } },
    );
  }
  events.push({ type: "message_end", message: { role: "assistant", stopReason: "error", content: [], errorMessage: "Codex error: The usage limit has been reached" } });
} else {
  events = process.env.FAKE_EVENTS
    ? JSON.parse(process.env.FAKE_EVENTS)
    : [
        { type: "message_end", message: { role: "user", content: argv.join(" ") } },
        { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: echoed }] } },
      ];
}
for (const ev of events) console.log(JSON.stringify(ev));
if (process.env.FAKE_RAW) process.stdout.write(process.env.FAKE_RAW);
process.stderr.write(`fake-pi argv: ${argv.join(" ")}\n`);
// Let stdout drain even when the delta stream fills the pipe.
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);

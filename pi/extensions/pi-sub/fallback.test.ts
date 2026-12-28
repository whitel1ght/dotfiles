import assert from "node:assert/strict";
import test from "node:test";

import { QuotaFailureTracker, fallbackArgv, isQuotaFailure } from "./fallback.ts";

const error = (errorMessage: string) => ({
  type: "message_end",
  message: { role: "assistant", stopReason: "error", content: [], errorMessage },
});

test("isQuotaFailure recognizes quota and rate-limit terminal errors", () => {
  assert.equal(isQuotaFailure([error("Codex error: The usage limit has been reached")]), true);
  assert.equal(isQuotaFailure([error("The ChatGPT user has reached their Subscription Sharing usage limit.")]), true);
  assert.equal(isQuotaFailure([error("429 Too Many Requests")]), true);
  assert.equal(isQuotaFailure([error("You exceeded your current quota")]), true);
  assert.equal(isQuotaFailure([error("400 model_not_found")]), false);
  assert.equal(isQuotaFailure([error("This content was flagged for possible cybersecurity risk")]), false);
  assert.equal(
    isQuotaFailure([
      error("Codex error: The usage limit has been reached"),
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } },
    ]),
    false,
  );
});

test("QuotaFailureTracker mirrors isQuotaFailure while streaming", () => {
  const events = [
    error("429 Too Many Requests"),
    { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "late" }] } },
  ];
  const tracker = new QuotaFailureTracker();
  assert.equal(tracker.failure, false);
  tracker.push(events[0]);
  assert.equal(tracker.failure, true);
  tracker.push(events[1]);
  assert.equal(tracker.failure, isQuotaFailure(events));
});

test("fallbackArgv swaps provider/model and inserts missing flags", () => {
  assert.deepEqual(
    fallbackArgv(["pi", "--provider", "openai-codex", "--model", "gpt-6.1-terra:max", "--", "task"]),
    ["pi", "--provider", "opencode-go", "--model", "deepseek-v4.1-flash", "--", "task"],
  );
  assert.deepEqual(
    fallbackArgv(["pi", "--model", "local-model", "--", "task"]),
    ["pi", "--provider", "opencode-go", "--model", "deepseek-v4.1-flash", "--", "task"],
  );
});

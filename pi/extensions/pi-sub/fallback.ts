// When luna/terra quota is exhausted, rerun the agent once on the fallback
// model so a day session gets a result instead of a dead wake.

export const FALLBACK_MODEL = "opencode-go/deepseek-v4.1-flash";

const QUOTA_ERROR = /usage limit|rate.?limit|quota|too many requests|\b429\b/i;

/** True when the terminal assistant message failed on provider quota/rate limit. */
export function isQuotaFailure(events: object[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; message?: Record<string, unknown> };
    if (e?.type !== "message_end" || e.message?.role !== "assistant") continue;
    if (e.message.stopReason !== "error") return false;
    return QUOTA_ERROR.test(String(e.message.errorMessage ?? ""));
  }
  return false;
}

/** Rewrite `--provider`/`--model` in a child argv to FALLBACK_MODEL. */
export function fallbackArgv(argv: string[]): string[] {
  const [provider, model] = FALLBACK_MODEL.split("/");
  const next = [...argv];
  const modelAt = next.indexOf("--model");
  const providerAt = next.indexOf("--provider");
  if (providerAt >= 0) next[providerAt + 1] = provider;
  if (modelAt >= 0) next[modelAt + 1] = model;
  if (modelAt < 0) {
    const sep = next.indexOf("--");
    const at = sep >= 0 ? sep : next.length;
    if (providerAt < 0) next.splice(at, 0, "--provider", provider, "--model", model);
    else next.splice(at, 0, "--model", model);
  } else if (providerAt < 0) {
    next.splice(modelAt, 0, "--provider", provider);
  }
  return next;
}

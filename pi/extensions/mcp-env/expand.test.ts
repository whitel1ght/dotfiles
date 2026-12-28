import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { expandConfig, expandServers } from "./src/expand.ts";

test("expands ${VAR} in every string, url and oauth.clientId included", () => {
  const { config, missing } = expandConfig(
    { url: "https://x/tenants/${TENANT}/mcp", oauth: { clientId: "${ID}", callbackPort: 1 }, args: ["--k=${ID}"] },
    { TENANT: "t1", ID: "c1" },
  );
  assert.deepEqual(config, { url: "https://x/tenants/t1/mcp", oauth: { clientId: "c1", callbackPort: 1 }, args: ["--k=c1"] });
  assert.deepEqual(missing, []);
});

test("reports unset and empty variables", () => {
  assert.deepEqual(expandConfig({ a: "${A}", b: "${B}-${A}" }, { B: "" }).missing, ["A", "B"]);
});

test("leaves !command values and $plain text alone", () => {
  const { config } = expandConfig({ h: "!echo ${X}", p: "$5 or $X" }, { X: "x" });
  assert.deepEqual(config, { h: "!echo ${X}", p: "$5 or $X" });
});

test("a server with an unset variable is skipped, the rest are kept", () => {
  const out = expandServers({ mcpServers: { a: { url: "https://${OK}" }, b: { url: "https://${NOPE}" } } }, { OK: "a.dev" });
  assert.deepEqual(out.servers, [{ name: "a", config: { url: "https://a.dev" } }]);
  assert.deepEqual(out.skipped, [{ name: "b", missing: ["NOPE"] }]);
});

function committed(): unknown {
  return JSON.parse(readFileSync(new URL("../../mcp-servers.json", import.meta.url), "utf8"));
}

test("the committed mcp-servers.json names its secrets only as variables", () => {
  const out = expandServers(committed(), {});
  assert.deepEqual(out.servers.map((s) => s.name), ["decisions", "mixpanel", "epictime", "radius", "chrome-devtools"]);
  assert.deepEqual(out.skipped, [
    { name: "slack", missing: ["SLACK_MCP_CLIENT_ID", "SLACK_MCP_CLIENT_SECRET"] },
  ]);
});

test("the committed decisions server is unchanged", () => {
  const { servers } = expandServers(committed(), {});
  assert.deepEqual(servers.find((s) => s.name === "decisions"), {
    name: "decisions",
    config: {
      command: "~/.local/bin/decisions",
      args: ["mcp"],
      description: "Ask the user through the decisions deck (tmux prefix y) instead of the chat",
      timeout: 3600,
      env: { DECISIONS_WAIT: "3000" },
    },
  });
});

test("mixpanel is the Claude OAuth endpoint, deferred, with no credentials", () => {
  const { servers } = expandServers(committed(), {});
  assert.deepEqual(servers.find((s) => s.name === "mixpanel"), {
    name: "mixpanel",
    config: {
      url: "https://mcp.mixpanel.com/mcp",
      description: "Query Mixpanel product analytics",
      exposure: "deferred",
    },
  });
});

test("epictime is the EpicTime OAuth endpoint, with no credentials", () => {
  const { servers } = expandServers(committed(), {});
  assert.deepEqual(servers.find((s) => s.name === "epictime"), {
    name: "epictime",
    config: {
      url: "https://time.epicmax.co/mcp",
      description: "EpicTime: track time and read reports as you (replaces Harvest from the new year; Harvest still works until then)",
    },
  });
});

test("radius uses pi's Radius auth provider without environment variables", () => {
  const { servers } = expandServers(committed(), {});
  assert.deepEqual(servers.find((s) => s.name === "radius"), {
    name: "radius",
    config: {
      url: "https://radius.pi.dev/mcp",
      auth: { provider: "radius" },
    },
  });
});

test("rejects a file without mcpServers", () => {
  assert.throws(() => expandServers({}, {}), /mcpServers/);
});

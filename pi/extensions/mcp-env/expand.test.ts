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
  assert.deepEqual(out.servers.map((s) => s.name), ["decisions", "mixpanel", "chrome-devtools"]);
  assert.deepEqual(out.skipped, [
    { name: "slack", missing: ["SLACK_MCP_CLIENT_ID", "SLACK_MCP_CLIENT_SECRET"] },
    { name: "outlook-calendar", missing: ["OUTLOOK_MCP_TENANT_ID", "OUTLOOK_MCP_CLIENT_ID"] },
  ]);
});

test("outlook-calendar is the Agent365 CalendarTools endpoint, with its tenant and client id expanded", () => {
  const { servers } = expandServers(committed(), { OUTLOOK_MCP_TENANT_ID: "tenant-1", OUTLOOK_MCP_CLIENT_ID: "client-1" });
  assert.deepEqual(servers.find((s) => s.name === "outlook-calendar"), {
    name: "outlook-calendar",
    config: {
      url: "https://agent365.svc.cloud.microsoft/agents/tenants/tenant-1/servers/mcp_CalendarTools",
      description: "Read and manage Outlook calendar events",
      oauth: {
        clientId: "client-1",
        authServerMetadataUrl: "https://login.microsoftonline.com/tenant-1/v2.0/.well-known/openid-configuration",
        callbackPort: 19876,
      },
    },
  });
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

test("rejects a file without mcpServers", () => {
  assert.throws(() => expandServers({}, {}), /mcpServers/);
});

// Explicit child guard for D-1712 subagents.
//
// pi-sub loads this file with `-e` for every subagent. A subagent gets no production
// tool and no production execution path, but it still has ordinary shell/file tools.
// This extension therefore refuses the same known `bash`/`bg_start` forms as the owner
// guard, refuses the owner tool name defensively, and treats the decisions queue as
// pending so a child cannot mutate a card.
//
// Coverage is deliberately narrow: guard.ts is a lexical check for recognized direct
// commands, not a shell parser. Arbitrary wrappers, variables, nested shells, MCP tools,
// codemode scripts and other harnesses are not covered. The owner extension keeps its
// tool `model-only` so codemode cannot call it.

import { DUPLO_LOGIN_TOOL_NAME } from "./duplo-login.ts";
import { DEV_EXEC_TOOL_NAME } from "./dev-exec.ts";
import { blockReason } from "./guard.ts";
import type { ExtensionApi } from "./host.ts";
import { INDEX_BUILD_TOOL_NAME, PROD_INDEX_BUILD_TOOL_NAME } from "./index-build.ts";
import { PLAN_TOOL_NAME } from "./plan-check.ts";
import { PROD_TOOL_NAME } from "./workflow.ts";

export const CHILD_BLOCK_MESSAGE =
  "Blocked: production Kubernetes execution is not available to a subagent. Hand the request back to the owner session; do not retry another way.";

export default function prodKubeChildGuard(pi: ExtensionApi): void {
  pi.on("tool_call", (event) => {
    if (event.toolName === PROD_TOOL_NAME || event.toolName === DUPLO_LOGIN_TOOL_NAME || event.toolName === PLAN_TOOL_NAME || event.toolName === INDEX_BUILD_TOOL_NAME || event.toolName === PROD_INDEX_BUILD_TOOL_NAME || event.toolName === DEV_EXEC_TOOL_NAME) {
      return { block: true, reason: CHILD_BLOCK_MESSAGE };
    }
    const reason = blockReason(
      event.toolName,
      event.input as Record<string, unknown>,
      { productionCardPending: true },
    );
    if (reason) return { block: true, reason };
  });
}
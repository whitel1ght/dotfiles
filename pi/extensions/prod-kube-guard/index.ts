// Owner-side D-1712 extension: one model-facing tool, one known-form tool_call guard.
//
// The tool is registered only after session_start reports `ctx.mode === "tui"` in a
// non-subagent process. Its execute path repeats that check, accepts only the exact
// `pods`/`deployments` enum, and delegates every command decision to workflow.ts. Other
// modes (json/print/rpc), subagents, and an explicit nested call therefore cannot reach
// production execution through this extension.
//
// The tool_call guard only recognizes the known `bash`/`bg_start` command forms that
// guard.ts classifies, plus a defensive block of this tool outside the owner TUI. It is
// not a shell parser and not a sandbox; nested shells, other tools, MCP servers, and
// codemode are outside what this hook can promise.

import {
  createApprovalGate,
  type ApprovalGate,
  type Card,
  type CardRef,
  type WaitResult,
} from "./approval.ts";
import { resolveProdKubeConfig } from "./config.ts";
import { createDecideAdapter } from "./deck.ts";
import { blockReason } from "./guard.ts";
import type { ExtensionApi, HostContext, ToolResult } from "./host.ts";
import {
  createOperations,
  nodeSpawn as nodeOperationSpawn,
  type ApprovedOutcome,
  type Operations,
} from "./operations.ts";
import {
  createWorkflow,
  isReadResource,
  PROD_TOOL_NAME,
  RESOURCES,
  type ProdKubeWorkflow,
  type WorkflowResult,
} from "./workflow.ts";

const OWNER_ONLY_MESSAGE =
  "Refused: this production read tool is available only in the owner interactive session. No production command ran.";
const BAD_RESOURCE_MESSAGE =
  "Refused: the production read resource must be exactly pods or deployments. No command ran.";
const INTERNAL_MESSAGE =
  "Stopped: the production read workflow failed unexpectedly. No further result is returned; check the deck before trying again.";

// This is the JSON Schema shape TypeBox emits for an exact two-value enum; Pi validates
// any JSON Schema from the tool definition.
const toolParameters = {
  type: "object",
  additionalProperties: false,
  required: ["resource"],
  properties: {
    resource: {
      type: "string",
      enum: ["pods", "deployments"],
      description: "Exact fixed resource to read: pods or deployments.",
    },
  },
} as const;

export type ProdKubeGuardDeps = {
  readonly operations: Operations;
  readonly gate: ApprovalGate;
  /** Test seam; defaults to APPROVAL_TTL_MS. */
  readonly ttlMs?: number;
};

export type ProdKubeGuardRegistration = {
  readonly workflow: ProdKubeWorkflow;
};

/** Wire the real, inert adapters. Importing this module still starts nothing. */
export function realDeps(): ProdKubeGuardDeps {
  const config = resolveProdKubeConfig();
  const operations = createOperations(config.commands, { spawn: nodeOperationSpawn });
  const deck = createDecideAdapter({ decideBin: config.decidePath });
  const gate = createApprovalGate({
    now: () => Date.now(),
    fileCard: (card: Card, signal: AbortSignal): Promise<CardRef> =>
      deck.fileCard(card, signal),
    wait: async (cardId: string, signal: AbortSignal): Promise<WaitResult> => {
      const result = await deck.wait(cardId, signal);
      return { cardId: result.cardId, code: result.code, stdout: result.stdout };
    },
    retire: (cardId: string, reason: string): Promise<void> =>
      deck.retire(cardId, reason),
    run: (argv: readonly string[], signal: AbortSignal): Promise<unknown> =>
      operations.runApproved(argv, signal) as Promise<ApprovedOutcome>,
  });
  return { operations, gate };
}

function isOwnerTui(ctx: HostContext | null | undefined): boolean {
  return process.env.PI_SUBAGENT !== "1" && ctx?.mode === "tui";
}

/**
 * Register the owner extension. Exported with injected dependencies so integration
 * tests can exercise the same handlers without a spawn, deck, cluster, or credential.
 */
export function registerProdKubeGuard(
  pi: ExtensionApi,
  deps: ProdKubeGuardDeps,
): ProdKubeGuardRegistration {
  const workflow = createWorkflow({
    operations: deps.operations,
    gate: deps.gate,
    ttlMs: deps.ttlMs,
  });
  let toolRegistered = false;

  const productionCardPending = (): boolean => {
    try {
      return deps.gate.current() !== null;
    } catch {
      // If the pending-card state is unknown, keep model shells out of the queue.
      return true;
    }
  };

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === PROD_TOOL_NAME) {
      if (!isOwnerTui(ctx)) return { block: true, reason: OWNER_ONLY_MESSAGE };
      return;
    }
    const reason = blockReason(
      event.toolName,
      event.input as Record<string, unknown>,
      { productionCardPending },
    );
    if (reason) return { block: true, reason };
  });

  pi.on("session_start", (_event, ctx) => {
    if (isOwnerTui(ctx)) {
      if (toolRegistered) return;
      toolRegistered = true;
      pi.registerTool({
        name: PROD_TOOL_NAME,
        label: "Production Kubernetes read",
        description:
          "Read the fixed prod01 context's pods or deployments through the production guard. It accepts only the exact resource enum, runs a dry preflight check, stages separate deck cards for any required login and for the read, and returns only a successful read's rows fenced as untrusted data. Owner interactive session only.",
        promptSnippet:
          "Read prod01 pods or deployments through the fixed approval workflow",
        promptGuidelines: [
          "Use prod_kube_read when the user asks for a prod01 pod or deployment list; it accepts only resource pods or deployments and no argv.",
          "If prod_kube_read returns a blocked or cancelled result, stop that request and do not retry the same read through bash or another tool.",
        ],
        parameters: toolParameters,
        exposure: "model-only",
        executionMode: "sequential",
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          if (!isOwnerTui(ctx)) {
            return blockedToolResult(OWNER_ONLY_MESSAGE, "owner-only");
          }
          const resource = typeof params === "object" && params !== null
            ? params.resource
            : undefined;
          if (!isReadResource(resource)) {
            return blockedToolResult(BAD_RESOURCE_MESSAGE, "bad-resource");
          }

          let result: WorkflowResult;
          try {
            result = await workflow.run(resource, { signal });
          } catch {
            return blockedToolResult(INTERNAL_MESSAGE, "internal-error");
          }
          if (result.kind === "read") {
            return {
              content: [{ type: "text" as const, text: result.content }],
              details: {
                kind: "read" as const,
                resource: result.resource,
                cardId: result.cardId,
              },
            };
          }
          return blockedToolResult(result.message, result.reason);
        },
      });
      return;
    }

    // A non-owner session must not keep an owner-registered tool active.
    const getActive = pi.getActiveTools?.bind(pi);
    const setActive = pi.setActiveTools?.bind(pi);
    if (getActive && setActive) {
      const active = getActive();
      if (active.includes(PROD_TOOL_NAME)) {
        setActive(active.filter((name) => name !== PROD_TOOL_NAME));
      }
    }
  });

  pi.on("session_shutdown", () => {
    workflow.cancel("cancelled");
  });
  pi.on("session_before_switch", () => {
    workflow.cancel("switched");
  });
  pi.on("session_before_fork", () => {
    workflow.cancel("switched");
  });

  return { workflow };
}

function blockedToolResult(text: string, reason: string): ToolResult {
  return {
    content: [{ type: "text", text }],
    details: { kind: "blocked", reason },
    isError: true,
  };
}

export default function prodKubeGuard(pi: ExtensionApi): void {
  // Subagents load the explicit child guard, never this owner extension.
  if (process.env.PI_SUBAGENT === "1") return;
  registerProdKubeGuard(pi, realDeps());
}

// Keep these values exported for tests and documentation; they are not model input.
export { BAD_RESOURCE_MESSAGE, INTERNAL_MESSAGE, OWNER_ONLY_MESSAGE, RESOURCES };